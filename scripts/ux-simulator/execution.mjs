import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tsImport } from 'tsx/esm/api';

const machinePath = 'app/src/application/persistence-save-machine.ts';
const testPath = 'app/src/application/persistence-save-machine.test.ts';
const platform = 'desktop';
const screen = 'WRT-01';
const scenarioId = 'observed-save-receipt';

// The canonical actor owns state transitions, guards and identity checks.
// This fixture supplies only an isolated service response and known test inputs.
export async function captureSaveEvidence(source, repositoryRoot, sourceSha, observed) {
  const definition = source.location(machinePath, 'export function createPersistenceSaveMachine');
  const expectation = source.location(testPath, 'a lost response is re-checked under the same operation ID');
  if (!definition || !expectation || !observed.screens.some(({ id, platform: scope }) => id === screen && scope === platform)) {
    return;
  }
  const require = createRequire(pathToFileURL(join(repositoryRoot, 'app/package.json')));
  const { createActor, waitFor } = require('xstate');
  const { createPersistenceSaveMachine } = await tsImport(pathToFileURL(join(repositoryRoot, machinePath)).href, import.meta.url);
  const identity = { projectId: 'synthetic-project', documentId: 'synthetic-document' };
  const operationId = 'synthetic-operation';
  const actorId = 'ux-save-evidence';
  const calls = [];
  const states = new Map();
  const transitions = [];
  let previous;
  const stateKey = value => screen + '/server/' + states.size + '/' + value;
  const actor = createActor(
    createPersistenceSaveMachine({
      createOperationId: () => 'synthetic-new-operation',
      async protectDraft() {
        return 'protected';
      },
      async saveOperation(input) {
        calls.push(input.operationId);
        if (calls.length === 1) throw new Error('synthetic lost response');
        return { kind: 'confirmed' };
      },
      async protectNavigation() {
        return { result: 'protected' };
      },
    }),
    {
      id: actorId,
      inspect(event) {
        if (event.type !== '@xstate.snapshot' || event.actorRef.id !== actorId) return;
        const current = event.snapshot.value?.server;
        if (typeof current !== 'string' || current === previous?.state) return;
        const currentId = stateKey(current);
        states.set(currentId, { id: currentId, platform, screen, label: current, source: definition });
        if (previous) {
          const codeLocation = source.location(machinePath, '"' + event.event.type + '"') ?? definition;
          transitions.push({
            id: 'executed-save.' + previous.state + '.' + current + '.' + transitions.length,
            platform,
            screen,
            from: previous.id,
            to: currentId,
            event: event.event.type,
            source: codeLocation,
            method: 'trace',
            evidence: { expectation, sourceSha, method: 'isolated-canonical-actor', outcome: 'passed' },
            context: { operationId: event.snapshot.context.operation?.operationId ?? null },
          });
        }
        previous = { id: currentId, state: current };
      },
    },
  );
  try {
    actor.start();
    actor.send({
      type: 'RECOVERY.READY',
      identity,
      recovery: 'pending-save',
      generation: 2,
      draftProtected: true,
      operationId,
      operationGeneration: 2,
    });
    await waitFor(actor, snapshot => snapshot.matches({ server: 'unknown' }), { timeout: 1_000 });
    // A lost response is not a confirmation: the operation stays, and the machine holds the failure kind.
    assert.equal(actor.getSnapshot().context.operation?.operationId, operationId);
    assert.equal(actor.getSnapshot().context.error, 'save-failed');
    actor.send({ type: 'SAVE.RETRY', identity });
    await waitFor(actor, snapshot => snapshot.matches({ server: 'idle' }) && snapshot.context.operation === null, { timeout: 1_000 });
    assert.deepEqual(calls, [operationId, operationId]);
  } finally {
    actor.stop();
  }
  assert.ok(transitions.length > 0);
  observed.states.push(...states.values());
  observed.transitions.push(...transitions);
  observed.scenarios.push({
    id: scenarioId,
    platform,
    platforms: [platform],
    screens: [screen],
    label: '正規保存機械 · 応答不明と同一操作の照合',
    initial: transitions[0].from,
    source: expectation,
  });
}
