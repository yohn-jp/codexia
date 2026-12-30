import type { SnapshotId, SpeakerStateKind, SpeakerStatePort } from '@codexia/contracts';
import type { JobHistoryDatabase } from './job-history-store.js';
import { readQueryAsset } from './query-assets.js';

const GET_SQL: Record<SpeakerStateKind, string> = {
  'rule-gate': readQueryAsset('speaker-state/get-rule-gate'),
  evaluation: readQueryAsset('speaker-state/get-evaluation'),
};
const PUT_SQL: Record<SpeakerStateKind, string> = {
  'rule-gate': readQueryAsset('speaker-state/put-rule-gate'),
  evaluation: readQueryAsset('speaker-state/put-evaluation'),
};

export class SpeakerStateError extends Error {
  readonly code = 'speaker_state_unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'SpeakerStateError';
  }
}

/** PostgreSQL-backed Speaker state. Failures are errors; only an absent row reads as undefined. */
export function createPostgresSpeakerState(database: JobHistoryDatabase): SpeakerStatePort {
  return {
    async get(kind, snapshot: SnapshotId, engineDigest) {
      try {
        const result = await database.query<{ identity: unknown; value: unknown }>(GET_SQL[kind], [
          snapshot.projectId,
          snapshot.projectVersion,
          engineDigest,
        ]);
        return result.rows[0];
      } catch {
        throw new SpeakerStateError('Speaker durable state could not be read');
      }
    },
    async put(kind, snapshot: SnapshotId, engineDigest, identity, value) {
      try {
        await database.query(PUT_SQL[kind], [
          snapshot.projectId,
          snapshot.projectVersion,
          engineDigest,
          JSON.stringify(identity),
          JSON.stringify(value),
        ]);
      } catch {
        throw new SpeakerStateError('Speaker durable state could not be written');
      }
    },
  };
}
