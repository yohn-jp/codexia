import assert from 'node:assert/strict';
import test from 'node:test';
import { createActor } from 'xstate';
import { createOwnerPasskeyReauthMachine } from './owner-passkey-reauth-machine.js';

test('[TEST-UI-006-005] a cancelled WebAuthn ceremony cannot report reauthentication success', async () => {
  let calls = 0;
  const actor = createActor(
    createOwnerPasskeyReauthMachine(async () => {
      calls += 1;
      throw { code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY' };
    }),
  );
  actor.start();
  actor.send({ type: 'REAUTHENTICATE' });
  await new Promise<void>(resolve =>
    actor.subscribe(snapshot => {
      if (snapshot.matches('cancelled')) resolve();
    }),
  );
  assert.equal(calls, 1);
  assert.equal('token' in actor.getSnapshot().context, false);
  actor.stop();
});

test('the actor reports success without storing authentication credentials', async () => {
  const actor = createActor(createOwnerPasskeyReauthMachine(async () => undefined));
  actor.start();
  actor.send({ type: 'REAUTHENTICATE' });
  await new Promise<void>(resolve =>
    actor.subscribe(snapshot => {
      if (snapshot.matches('success')) resolve();
    }),
  );
  assert.equal(actor.getSnapshot().matches('success'), true);
  assert.equal('token' in actor.getSnapshot().context, false);
  actor.stop();
});

test('a relying-party configuration error fails reauthentication instead of being treated as a cancellation', async () => {
  const actor = createActor(
    createOwnerPasskeyReauthMachine(async () => {
      throw { code: 'ERROR_INVALID_RP_ID', message: 'The request was cancelled because the RP ID is not valid' };
    }),
  );
  actor.start();
  actor.send({ type: 'REAUTHENTICATE' });
  await new Promise<void>(resolve =>
    actor.subscribe(snapshot => {
      if (snapshot.matches('cancelled') || snapshot.matches('failed')) resolve();
    }),
  );
  assert.equal(actor.getSnapshot().matches('failed'), true);
  actor.stop();
});
