import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModuleActionContext, ModuleChangeOperation, ModuleChangeSetProposal, SnapshotReader } from '@codexia/contracts';
import { createReadingActions } from './reading-actions.js';
import { parseReadingDictionary, READING_DICTIONARY_PATH } from './readings.js';

const snapshot = { projectId: 'reading-fixture', projectVersion: 3 };

function harness(stored: string | null) {
  const proposed: ModuleChangeOperation[] = [];
  const evidence: NonNullable<ModuleChangeSetProposal['evidence']>[number][] = [];
  const reader = {
    snapshot,
    async read(path: string) {
      return stored !== null && path === READING_DICTIONARY_PATH ? { content: stored, revision: 'a'.repeat(64) } : null;
    },
  } as unknown as SnapshotReader;
  const context = {
    projectId: snapshot.projectId,
    reader,
    signal: new AbortController().signal,
    async proposeChangeSet(input: ModuleChangeSetProposal) {
      proposed.push(...input.operations);
      evidence.push(...(input.evidence ?? []));
      return { id: 'change-1', projectId: snapshot.projectId };
    },
  } as unknown as ModuleActionContext;
  const run = async (id: string, input: unknown) => {
    const action = createReadingActions().find(candidate => candidate.id === id);
    assert.ok(action);
    return action.invoke(action.inputSchema.parse(input), context);
  };
  return { run, proposed, evidence };
}

const stored = JSON.stringify({ schemaVersion: 1, entries: [{ id: 'reading-1', surface: '佳苗', readings: ['かなえ'] }] });

test('a proposal writes the whole dictionary against the revision it read and leaves other entries', async () => {
  const { run, proposed, evidence } = harness(stored);
  const result = await run('search.readings.propose', { surface: ' エルディア王国 ', readings: ['えるでぃあおうこく'], kind: '国家' });
  assert.equal(result.ok, true);
  const [operation] = proposed;
  assert.ok(operation?.type === 'module.artifact.save' && operation.content !== null);
  assert.equal(operation.path, READING_DICTIONARY_PATH);
  assert.equal(evidence[0]?.paths[0]?.revision, 'a'.repeat(64));
  const next = parseReadingDictionary(JSON.parse(operation.content));
  assert.deepEqual(next.entries.map(entry => entry.surface).sort(), ['エルディア王国', '佳苗']);
});

test('readings that only differ in kana width, blank or control characters are refused without a proposal', async () => {
  for (const readings of [['ギンガ', 'ぎんが'], [' '], ['ぎん\nが'], []]) {
    const { run, proposed } = harness(null);
    await assert.rejects(run('search.readings.propose', { surface: '銀河', readings }));
    assert.equal(proposed.length, 0);
  }
});

test('an unknown entry is neither updated nor removed', async () => {
  const unknown = harness(stored);
  await assert.rejects(unknown.run('search.readings.propose', { id: 'reading-2', surface: '銀河', readings: ['ぎんが'] }), {
    code: 'reading_not_found',
  });
  await assert.rejects(unknown.run('search.readings.remove', { id: 'reading-2' }), { code: 'reading_not_found' });
  assert.equal(unknown.proposed.length, 0);
});

test('a broken dictionary is reported as unavailable instead of as empty', async () => {
  const result = await harness('{').run('search.readings.list', {});
  assert.deepEqual(result.ok && result.data, { entries: [], warning: 'reading_dictionary_unavailable' });
});

test('an oversized dictionary takes no addition or update, even one that would bring it under the limit', async () => {
  const long = JSON.stringify({ schemaVersion: 1, entries: [{ id: 'reading-1', surface: '佳苗', readings: ['かなえ'] }] });
  const { run, proposed } = harness(`${long}${' '.repeat(1024 * 1024)}`);
  await assert.rejects(run('search.readings.propose', { id: 'reading-1', surface: '佳', readings: ['か'] }), { code: 'invalid_input' });
  assert.equal(proposed.length, 0);
  assert.equal((await run('search.readings.remove', { id: 'reading-1' })).ok, true);
});

test('the published input schema states the length limits', () => {
  const propose = createReadingActions().find(action => action.id === 'search.readings.propose');
  const schema = propose?.inputSchema.toJSONSchema?.() as { properties: Record<string, { maxLength?: number; maxItems?: number }> };
  assert.equal(schema.properties.surface?.maxLength, 256);
  assert.equal(schema.properties.kind?.maxLength, 32);
  assert.equal(schema.properties.readings?.maxItems, 8);
});
