import { createHash } from 'node:crypto';
import type {
  RecentActivityInput as ContractRecentActivityInput,
  RecentActivityItem as ContractRecentActivityItem,
} from '@codexia/contracts';
import { runClientTransaction } from '@codexia/persistence-postgres';
import type { PoolClient } from 'pg';
import type { JobHistoryDatabase } from './job-history-store.js';
import { isPostgresRevisionId } from './postgres-revision-id.js';

export type RecentActivityInput = ContractRecentActivityInput;
export type RecentActivityItem = ContractRecentActivityItem;

const MAX_PARTITIONS = 20_000;
// Logical size of the cursor state and of the writer-order state, each bounded like the retired stored documents.
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const INPUT_FIELDS = new Set(['sceneId', 'baseRevisionId', 'sentenceOffset', 'pageIndex', 'deviceType']);

interface RecentActivityOrder {
  writer: string;
  sequence: number;
}

interface CursorRow {
  device_type: 'desktop' | 'mobile';
  scene_id: string;
  base_revision_id: string | null;
  sentence_offset: string | null;
  page_index: string | null;
  updated_at: Date;
  current_writer: string | null;
}

export class RecentActivityStoreError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RecentActivityStoreError';
  }
}

/** Host-owned recent editor/reader cursors in PostgreSQL. Each operation is one transaction locked per owner/project. */
export class RecentActivityStore {
  constructor(private readonly database: JobHistoryDatabase) {}

  async list(ownerScope: string, projectId: string): Promise<RecentActivityItem[]> {
    const ownerKey = hash(validateOwnerScope(ownerScope));
    const identity = normalizeProjectId(projectId);
    return this.transaction(ownerKey, identity, async client =>
      (await loadCursors(client, ownerKey, identity)).map(toItem).sort(newestFirst),
    );
  }

  async upsert(
    ownerScope: string,
    projectId: string,
    input: RecentActivityInput,
    order?: RecentActivityOrder,
  ): Promise<RecentActivityItem[]> {
    const ownerKey = hash(validateOwnerScope(ownerScope));
    const identity = normalizeProjectId(projectId);
    const normalizedInput = normalizeInput(input);
    if (
      order &&
      (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(order.writer) ||
        !Number.isSafeInteger(order.sequence) ||
        order.sequence < 1)
    )
      invalidRecord('Recent activity order is invalid');
    return this.transaction(ownerKey, identity, async client => {
      const rows = await loadCursors(client, ownerKey, identity);
      // One global lock (always taken after the partition lock) makes the partition, cursor-size and order-size
      // decisions atomic with their writes, including writes to other partitions.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('codexia.activity.partitions'))");
      const items = await this.applyUpsert(client, ownerKey, identity, normalizedInput, order, rows);
      await assertWithinCapacity(client);
      return items;
    });
  }

  private async applyUpsert(
    client: PoolClient,
    ownerKey: string,
    identity: string,
    normalizedInput: RecentActivityInput,
    order: RecentActivityOrder | undefined,
    rows: CursorRow[],
  ): Promise<RecentActivityItem[]> {
    {
      if (rows.length === 0) {
        const counted = await client.query<{ n: string }>(
          'SELECT count(*) AS n FROM (SELECT DISTINCT owner_key, project_id FROM codexia_activity.cursor) partitions',
        );
        if (Number(counted.rows[0]?.n) >= MAX_PARTITIONS) {
          throw new RecentActivityStoreError('recent_activity_history_full', 'Recent activity history exceeds its entry limit');
        }
      }
      const existing = rows.find(row => row.device_type === normalizedInput.deviceType);
      const writerKey = order ? hash(order.writer) : undefined;
      const previous =
        writerKey && existing
          ? (
              await client.query<{ sequence: string; page_sequence: string }>(
                `SELECT sequence, page_sequence FROM codexia_activity.writer
                 WHERE owner_key=$1 AND project_id=$2 AND device_type=$3 AND writer_key=$4`,
                [ownerKey, identity, normalizedInput.deviceType, writerKey],
              )
            ).rows[0]
          : undefined;
      const previousSequence = previous ? Number(previous.sequence) : undefined;
      const previousPageSequence = previous ? Number(previous.page_sequence) : undefined;
      if (
        order &&
        writerKey &&
        previousSequence !== undefined &&
        previousPageSequence !== undefined &&
        order.sequence <= previousSequence
      ) {
        // An older reading report can still supply the page omitted by a newer writing
        // report. Never change the newer cursor or timestamp, and never apply the old
        // page over another writer's current record.
        if (
          order.sequence < previousSequence &&
          order.sequence > previousPageSequence &&
          normalizedInput.pageIndex !== undefined &&
          existing &&
          existing.scene_id === normalizedInput.sceneId &&
          existing.current_writer === writerKey
        ) {
          await client.query(`UPDATE codexia_activity.cursor SET page_index=$4 WHERE owner_key=$1 AND project_id=$2 AND device_type=$3`, [
            ownerKey,
            identity,
            normalizedInput.deviceType,
            normalizedInput.pageIndex,
          ]);
          await client.query(
            `UPDATE codexia_activity.writer SET page_sequence=$5
             WHERE owner_key=$1 AND project_id=$2 AND device_type=$3 AND writer_key=$4`,
            [ownerKey, identity, normalizedInput.deviceType, writerKey, order.sequence],
          );
        }
        return (await loadCursors(client, ownerKey, identity)).map(toItem).sort(newestFirst);
      }
      const pageIndex =
        normalizedInput.pageIndex !== undefined
          ? normalizedInput.pageIndex
          : existing?.scene_id === normalizedInput.sceneId && existing.page_index !== null
            ? Number(existing.page_index)
            : null;
      await client.query(
        `INSERT INTO codexia_activity.cursor (owner_key, project_id, device_type, scene_id, sentence_offset, page_index, updated_at, current_writer, base_revision_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,$8)
         ON CONFLICT (owner_key, project_id, device_type) DO UPDATE SET
           scene_id=EXCLUDED.scene_id, sentence_offset=EXCLUDED.sentence_offset, page_index=EXCLUDED.page_index,
           updated_at=EXCLUDED.updated_at, current_writer=NULL, base_revision_id=EXCLUDED.base_revision_id`,
        [
          ownerKey,
          identity,
          normalizedInput.deviceType,
          normalizedInput.sceneId,
          normalizedInput.sentenceOffset,
          pageIndex,
          new Date().toISOString(),
          normalizedInput.baseRevisionId ?? null,
        ],
      );
      if (order && writerKey) {
        // A document transition closes the previous visit. A report newer than that
        // visit may still supply an omitted page for this one.
        const pageSequence =
          normalizedInput.pageIndex !== undefined
            ? order.sequence
            : existing && existing.scene_id !== normalizedInput.sceneId
              ? (previousSequence ?? 0)
              : (previousPageSequence ?? 0);
        await client.query(
          `INSERT INTO codexia_activity.writer (owner_key, project_id, device_type, writer_key, sequence, page_sequence)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (owner_key, project_id, device_type, writer_key) DO UPDATE SET sequence=EXCLUDED.sequence, page_sequence=EXCLUDED.page_sequence`,
          [ownerKey, identity, normalizedInput.deviceType, writerKey, order.sequence, pageSequence],
        );
        await client.query(`UPDATE codexia_activity.cursor SET current_writer=$4 WHERE owner_key=$1 AND project_id=$2 AND device_type=$3`, [
          ownerKey,
          identity,
          normalizedInput.deviceType,
          writerKey,
        ]);
      }
      return (await loadCursors(client, ownerKey, identity)).map(toItem).sort(newestFirst);
    }
  }

  private async transaction<T>(ownerKey: string, projectId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    let client: PoolClient;
    try {
      client = await this.database.connect();
    } catch {
      throw new RecentActivityStoreError('recent_activity_unavailable', 'Recent activity database is unavailable');
    }
    try {
      return await runClientTransaction(client, async () => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`codexia.activity|${ownerKey}|${projectId}`]);
        return work(client);
      });
    } catch (error) {
      if (error instanceof RecentActivityStoreError) throw error;
      throw new RecentActivityStoreError('recent_activity_unavailable', 'Recent activity database write failed');
    }
  }
}

/** Fails the whole transaction (cursor, writer fence and current writer unchanged) when a logical bound is exceeded. */
async function assertWithinCapacity(client: PoolClient): Promise<void> {
  const sizes = await client.query<{ cursor_bytes: string; order_bytes: string }>(
    `SELECT (SELECT COALESCE(sum(octet_length(to_jsonb(c)::text) + 1), 0) FROM codexia_activity.cursor c) AS cursor_bytes,
            (SELECT COALESCE(sum(octet_length(to_jsonb(w)::text) + 1), 0) FROM codexia_activity.writer w) AS order_bytes`,
  );
  const row = sizes.rows[0];
  if (Number(row?.cursor_bytes) > MAX_STATE_BYTES || Number(row?.order_bytes) > MAX_STATE_BYTES) {
    throw new RecentActivityStoreError('recent_activity_history_full', 'Recent activity history exceeds its storage limit');
  }
}

async function loadCursors(client: PoolClient, ownerKey: string, projectId: string): Promise<CursorRow[]> {
  return (
    await client.query<CursorRow>(
      `SELECT device_type, scene_id, base_revision_id, sentence_offset::text, page_index::text, updated_at, current_writer
       FROM codexia_activity.cursor WHERE owner_key=$1 AND project_id=$2`,
      [ownerKey, projectId],
    )
  ).rows;
}

function toItem(row: CursorRow): RecentActivityItem {
  return {
    sceneId: row.scene_id,
    ...(row.base_revision_id === null ? {} : { baseRevisionId: row.base_revision_id }),
    sentenceOffset: row.sentence_offset === null ? null : Number(row.sentence_offset),
    pageIndex: row.page_index === null ? null : Number(row.page_index),
    deviceType: row.device_type,
    updatedAt: row.updated_at.toISOString(),
  };
}

function normalizeInput(value: unknown): RecentActivityInput {
  if (!isRecord(value) || !hasOnlyKeys(value, INPUT_FIELDS)) invalidRecord('Recent activity input is invalid');
  const sceneId = boundedText(value.sceneId, 1, 512, 'scene ID');
  if (value.baseRevisionId !== undefined && !isPostgresRevisionId(value.baseRevisionId))
    invalidRecord('Recent activity revision is invalid');
  const sentenceOffset = value.sentenceOffset;
  if (sentenceOffset !== null && !Number.isSafeInteger(sentenceOffset)) invalidRecord('Recent activity sentence offset is invalid');
  if (value.deviceType !== 'desktop' && value.deviceType !== 'mobile') invalidRecord('Recent activity device type is invalid');
  if (
    value.pageIndex !== undefined &&
    value.pageIndex !== null &&
    (!Number.isSafeInteger(value.pageIndex) || (value.pageIndex as number) < 0)
  ) {
    invalidRecord('Recent activity page index is invalid');
  }
  return {
    sceneId,
    sentenceOffset: sentenceOffset as number | null,
    ...(value.baseRevisionId === undefined ? {} : { baseRevisionId: value.baseRevisionId }),
    ...(value.pageIndex === undefined ? {} : { pageIndex: value.pageIndex as number | null }),
    deviceType: value.deviceType,
  };
}

function normalizeProjectId(value: unknown): string {
  if (!isProjectId(value)) invalidRecord('Project identity is invalid');
  return value;
}

function isProjectId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,256}$/u.test(value);
}

function validateOwnerScope(value: unknown): string {
  return boundedText(value, 1, 256, 'owner scope');
}

function newestFirst(left: RecentActivityItem, right: RecentActivityItem): number {
  return right.updatedAt.localeCompare(left.updatedAt) || left.deviceType.localeCompare(right.deviceType);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, fields: ReadonlySet<string>): boolean {
  return Reflect.ownKeys(value).every(key => typeof key === 'string' && fields.has(key));
}

function boundedText(value: unknown, min: number, max: number, field: string): string {
  if (typeof value !== 'string' || value.length < min || value.length > max || hasControlCharacter(value)) {
    invalidRecord(`Recent activity ${field} is invalid`);
  }
  return value as string;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) return true;
  }
  return false;
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
function invalidRecord(message = 'Recent activity metadata is invalid'): never {
  throw new RecentActivityStoreError('recent_activity_record_invalid', message);
}
