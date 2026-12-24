import { fromPromise } from 'xstate';
import { isVersionConflict } from '../../api-error';
import { isStorageQuotaFailure } from './predicates';
import type {
  NavigationOutcome,
  PersistenceSaveIdentity,
  PersistenceSaveMachineServices,
  PersistenceSaveOperation,
  PersistenceSaveWriteControl,
  SaveOutcome,
} from './types';

/**
 * The machine's invoked actors. They only adapt a service port to an outcome the guards can judge; they decide
 * nothing and hold no state. The save actor never rejects: a failure becomes an `unknown` or `conflict` outcome.
 */
export function createActors(services: PersistenceSaveMachineServices, writeControl: PersistenceSaveWriteControl) {
  return {
    protectDraft: fromPromise(
      async ({
        input,
        signal,
      }: {
        input: { identity: PersistenceSaveIdentity; generation: number; dirty: boolean; explicitSaveRequired: boolean };
        signal: AbortSignal;
      }) => services.protectDraft(input, signal),
    ),
    saveOperation: fromPromise(
      async ({ input, signal }: { input: PersistenceSaveOperation; signal: AbortSignal }): Promise<SaveOutcome> => {
        try {
          const result = await services.saveOperation(input, signal, writeControl);
          return { ...result, operation: input };
        } catch (error) {
          if (isVersionConflict(error)) return { kind: 'conflict', operation: input, session: 'open', revisionId: null };
          return { kind: 'unknown', operation: input, session: 'open', failure: 'save-failed' };
        }
      },
    ),
    protectNavigation: fromPromise(
      async ({
        input,
        signal,
      }: {
        input: {
          requestId: string;
          identity: PersistenceSaveIdentity | null;
          generation: number;
          dirty: boolean;
          explicitSaveRequired: boolean;
        };
        signal: AbortSignal;
      }): Promise<NavigationOutcome> => {
        try {
          return { requestId: input.requestId, ...(await services.protectNavigation(input, signal)) };
        } catch (error) {
          return { requestId: input.requestId, result: isStorageQuotaFailure(error) ? 'journal-quota-exceeded' : 'journal-failed' };
        }
      },
    ),
  };
}
