import type { SnapshotId, SpeakerStateKind, SpeakerStatePort } from '@codexia/contracts';
import type { JobHistoryDatabase } from './job-history-store.js';

const TABLES: Record<SpeakerStateKind, { table: string; column: string; time: string }> = {
  'rule-gate': { table: 'codexia_speaker_state.rule_gate', column: 'gate', time: 'applied_at' },
  evaluation: { table: 'codexia_speaker_state.evaluation', column: 'report', time: 'evaluated_at' },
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
      const { table, column } = TABLES[kind];
      try {
        const result = await database.query<{ identity: unknown; value: unknown }>(
          `SELECT identity, ${column} AS value FROM ${table} WHERE project_id=$1 AND project_version=$2 AND engine_identity=$3`,
          [snapshot.projectId, snapshot.projectVersion, engineDigest],
        );
        return result.rows[0];
      } catch {
        throw new SpeakerStateError('Speaker durable state could not be read');
      }
    },
    async put(kind, snapshot: SnapshotId, engineDigest, identity, value) {
      const { table, column, time } = TABLES[kind];
      try {
        await database.query(
          `INSERT INTO ${table} (project_id, project_version, engine_identity, identity, ${column})
           VALUES ($1,$2,$3,$4::jsonb,$5::jsonb)
           ON CONFLICT (project_id, project_version, engine_identity)
           DO UPDATE SET identity=EXCLUDED.identity, ${column}=EXCLUDED.${column}, ${time}=clock_timestamp()`,
          [snapshot.projectId, snapshot.projectVersion, engineDigest, JSON.stringify(identity), JSON.stringify(value)],
        );
      } catch {
        throw new SpeakerStateError('Speaker durable state could not be written');
      }
    },
  };
}
