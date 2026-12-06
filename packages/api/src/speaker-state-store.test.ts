import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import { Pool } from 'pg';
import { createPostgresSpeakerState, SpeakerStateError } from './speaker-state-store.js';

const url = process.env.CODEXIA_TEST_DATABASE_URL;
if (!url) throw new Error('CODEXIA_TEST_DATABASE_URL is required for PostgreSQL speaker state tests');

let pool: Pool;
const snapshot = { projectId: 'project-1', projectVersion: 3 };
const digest = 'a'.repeat(64);

before(async () => {
  await initializeFreshPostgresSchema(url);
  pool = new Pool({ connectionString: url });
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await pool.query('TRUNCATE codexia_speaker_state.rule_gate, codexia_speaker_state.evaluation');
});

describe('PostgreSQL speaker state', () => {
  it('distinguishes absent from an empty applied gate and survives a new port instance', async () => {
    const port = createPostgresSpeakerState(pool);
    assert.equal(await port.get('rule-gate', snapshot, digest), undefined);
    await port.put('rule-gate', snapshot, digest, { engineVersion: '1' }, {});
    const restarted = createPostgresSpeakerState(pool);
    assert.deepEqual(await restarted.get('rule-gate', snapshot, digest), { identity: { engineVersion: '1' }, value: {} });
    assert.equal(await restarted.get('evaluation', snapshot, digest), undefined, 'evaluation is independent of the gate');
  });

  it('replaces the row for the same snapshot and engine, keeping other versions', async () => {
    const port = createPostgresSpeakerState(pool);
    await port.put('evaluation', snapshot, digest, { engineVersion: '1' }, { n: 1 });
    await port.put('evaluation', snapshot, digest, { engineVersion: '1' }, { n: 2 });
    await port.put('evaluation', { ...snapshot, projectVersion: 4 }, digest, { engineVersion: '1' }, { n: 9 });
    assert.deepEqual((await port.get('evaluation', snapshot, digest))?.value, { n: 2 });
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM codexia_speaker_state.evaluation')).rows[0].n, 2);
  });

  it('fails instead of returning absence or success when the database is unavailable', async () => {
    const dead = new Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none', connectionTimeoutMillis: 500 });
    const port = createPostgresSpeakerState(dead);
    await assert.rejects(port.get('rule-gate', snapshot, digest), SpeakerStateError);
    await assert.rejects(port.put('rule-gate', snapshot, digest, {}, {}), SpeakerStateError);
    await dead.end();
  });

  it('rejects malformed identity keys at the database', async () => {
    await assert.rejects(
      pool.query(
        `INSERT INTO codexia_speaker_state.rule_gate (project_id, project_version, engine_identity, identity, gate) VALUES ('p',1,'xyz','{}','{}')`,
      ),
    );
  });
});
