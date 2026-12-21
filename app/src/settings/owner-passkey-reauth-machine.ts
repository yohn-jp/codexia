import { assign, fromPromise, setup } from 'xstate';
import { classifyAuthFailure } from './owner-auth-client';

export type OwnerPasskeyReauthenticate = () => Promise<void>;
interface Context {
  readonly reauthenticate: OwnerPasskeyReauthenticate;
  readonly error: unknown;
}

export const createOwnerPasskeyReauthMachine = (reauthenticate: OwnerPasskeyReauthenticate) =>
  setup({
    types: {
      context: {} as Context,
      events: {} as { readonly type: 'REAUTHENTICATE' },
    },
    actors: {
      reauthenticate: fromPromise<void, { reauthenticate: OwnerPasskeyReauthenticate }>(({ input }) => input.reauthenticate()),
    },
    guards: {
      wasCancelled: ({ event }) => 'error' in event && classifyAuthFailure(event.error) === 'cancelled',
    },
    actions: {
      begin: assign({ error: null }),
      saveError: assign(({ event }) => ({ error: 'error' in event ? event.error : null })),
    },
  }).createMachine({
    id: 'ownerPasskeyReauthentication',
    initial: 'idle',
    context: () => ({ reauthenticate, error: null }),
    states: {
      idle: { on: { REAUTHENTICATE: { target: 'authenticating', actions: 'begin' } } },
      authenticating: {
        invoke: {
          src: 'reauthenticate',
          input: ({ context }) => ({ reauthenticate: context.reauthenticate }),
          onDone: { target: 'success' },
          onError: [
            { guard: 'wasCancelled', target: 'cancelled', actions: 'saveError' },
            { target: 'failed', actions: 'saveError' },
          ],
        },
      },
      success: { on: { REAUTHENTICATE: { target: 'authenticating', actions: 'begin' } } },
      cancelled: { on: { REAUTHENTICATE: { target: 'authenticating', actions: 'begin' } } },
      failed: { on: { REAUTHENTICATE: { target: 'authenticating', actions: 'begin' } } },
    },
  });
