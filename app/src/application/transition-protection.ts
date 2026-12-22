import { waitFor } from 'xstate';
import type { AuthoringSaveActor, AuthoringView, TransitionProtection } from './authoring-coordinator-contracts';
import { minimalTextChanges } from './draft-changes';
import { selectPersistenceNavigationResult } from './persistence-save-machine';
import type { ActiveDocument } from './persistence-save-state';

export function createTransitionProtection<TEvidence>(dependencies: {
  readSession(): ActiveDocument<TEvidence> | null;
  readView(): AuthoringView | null;
  machine: AuthoringSaveActor;
  editorChanged(markdown: string, changes: ReturnType<typeof minimalTextChanges>): void;
  createId(): string;
}) {
  const { readSession, readView, machine, editorChanged, createId } = dependencies;
  let lastGrant: string | null = null;

  async function protectTransition(options: { intent?: number; isCurrent?: () => boolean } = {}): Promise<TransitionProtection> {
    lastGrant = null;
    const requestId = createId();
    readView()?.flushResume();
    let editor: 'ready' | 'composing' | 'unavailable' = 'ready';
    let observed: string | undefined;
    const view = readView();
    if (view) {
      try {
        observed = view.readForNavigation();
      } catch {
        editor = view.isComposing() ? 'composing' : 'unavailable';
      }
    }
    const current = readSession();
    if (current && observed !== undefined && observed !== current.markdown) {
      editorChanged(observed, minimalTextChanges(current.markdown, observed));
    }
    machine.send({ type: 'NAVIGATION.REQUESTED', requestId, intent: options.intent, editor });
    let result: ReturnType<typeof selectPersistenceNavigationResult>;
    try {
      const settled = await waitFor(machine, snapshot => selectPersistenceNavigationResult(snapshot, requestId).state !== 'pending', {
        timeout: Number.POSITIVE_INFINITY,
      });
      result = selectPersistenceNavigationResult(settled, requestId);
    } catch {
      return { allowed: false, reason: null };
    }
    if (result.state === 'allowed') {
      lastGrant = requestId;
      return { allowed: true };
    }
    if (result.state === 'blocked' && (!options.isCurrent || options.isCurrent())) return { allowed: false, reason: result.reason };
    return { allowed: false, reason: null };
  }

  function confirmTransition(): boolean {
    const requestId = lastGrant;
    lastGrant = null;
    if (!requestId) return false;
    let editor: 'ready' | 'composing' | 'unavailable' = 'ready';
    const view = readView();
    if (view) {
      try {
        const observed = view.readForNavigation();
        editor = view.isComposing() ? 'composing' : 'ready';
        const current = readSession();
        if (editor === 'ready' && current && observed !== undefined && observed !== current.markdown)
          editorChanged(observed, minimalTextChanges(current.markdown, observed));
      } catch {
        editor = view.isComposing() ? 'composing' : 'unavailable';
      }
    }
    const previous = selectPersistenceNavigationResult(machine.getSnapshot(), requestId);
    machine.send({ type: 'NAVIGATION.CONSUME', requestId, editor });
    return previous.state === 'allowed' && selectPersistenceNavigationResult(machine.getSnapshot(), requestId).state === 'consumed';
  }

  return { protectTransition, confirmTransition };
}

export type TransitionProtectionCommands = ReturnType<typeof createTransitionProtection>;
