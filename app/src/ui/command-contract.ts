/** UI commands carry explicit scalar identifiers, not arbitrary DOM references or business state. */
type CommandValues = Readonly<Record<string, string | number | boolean | null>>;

export interface CommandInvocation {
  readonly id: string;
  readonly scope: CommandValues;
  readonly args: CommandValues;
}

export type CommandAdmission = { kind: 'available' } | { kind: 'stale' | 'blocked' | 'busy'; reason: string };
export type CommandResult =
  | { kind: 'requested' | 'refused' | 'unknown' | 'invalid' | 'cancelled' }
  | Exclude<CommandAdmission, { kind: 'available' }>
  | { kind: 'failed'; error: unknown };

export interface CommandCandidate {
  readonly invocation: CommandInvocation;
  readonly label: string;
  /** Heading under which search lists the candidate. Presentation only, never part of its identity. */
  readonly group?: string;
  admission(): CommandAdmission;
  request(context?: { invoker?: HTMLElement }): Promise<CommandResult>;
}

interface CommandBinding<Args extends CommandValues> {
  /** The existing CTRL identifier; typed args distinguish semantics where one CTRL groups them. */
  id: string;
  scope: CommandValues;
  args: Args;
  label: string;
  group?: string;
  isCurrent(): boolean;
  /** The existing owner's availability/validation, not a second business guard. */
  blocked(): string | null;
  /** Only request the handler. Confirmation, receipt and unknown outcomes stay with the actual owner. */
  request(args: Args, context?: { invoker?: HTMLElement }): boolean | 'cancelled' | void | Promise<boolean | 'cancelled'> | Promise<void>;
}

function sameValues(expected: CommandValues, supplied: unknown): boolean {
  if (typeof supplied !== 'object' || supplied === null || Array.isArray(supplied)) return false;
  const values = supplied as Record<string, unknown>;
  const keys = Object.keys(expected);
  return Object.keys(values).length === keys.length && keys.every(key => Object.hasOwn(values, key) && values[key] === expected[key]);
}

export function commandKey({ id, scope, args }: CommandInvocation): string {
  return JSON.stringify([id, Object.entries(scope).sort(), Object.entries(args).sort()]);
}

/** A gate owns only the short-lived dispatch of a bound command, not the domain operation or its outcome. */
export function createCommandGate(readCurrent: () => readonly CommandCandidate[]) {
  const pending = new Set<string>();
  // Only the bindings produced by this owner can be resolved for dispatch. A held pointer/keyboard
  // candidate is an identity, not a permission or a closure to execute after the UI has changed.
  const bindings = new WeakMap<
    CommandCandidate,
    {
      admission: CommandCandidate['admission'];
      run(context?: { invoker?: HTMLElement }): ReturnType<CommandBinding<CommandValues>['request']>;
    }
  >();
  return {
    bind<Args extends CommandValues>(binding: CommandBinding<Args>): CommandCandidate {
      const invocation: CommandInvocation = {
        id: binding.id,
        scope: Object.freeze({ ...binding.scope }),
        args: Object.freeze({ ...binding.args }),
      };
      const key = commandKey(invocation);
      const admission = (): CommandAdmission => {
        if (!binding.isCurrent()) return { kind: 'stale', reason: '対象が変わりました。操作を選び直してください。' };
        const reason = binding.blocked();
        return reason === null ? { kind: 'available' } : { kind: 'blocked', reason };
      };
      const candidate: CommandCandidate = {
        invocation,
        label: binding.label,
        group: binding.group,
        admission,
        async request(context) {
          try {
            // The owner's reactive projection supplies display availability. This transient gate is only for dispatch.
            if (pending.has(key)) return { kind: 'busy', reason: '同じ操作を処理中です。' };
            const matches = readCurrent().filter(item => commandKey(item.invocation) === key);
            const current = matches.length === 1 ? bindings.get(matches[0]) : undefined;
            if (!current) return { kind: 'stale', reason: '対象が変わりました。操作を選び直してください。' };
            const status = current.admission();
            if (status.kind !== 'available') return status;
            pending.add(key);
            try {
              const result = await current.run(context);
              return { kind: result === false ? 'refused' : result === 'cancelled' ? 'cancelled' : 'requested' };
            } finally {
              pending.delete(key);
            }
          } catch (error) {
            return { kind: 'failed', error };
          }
        },
      };
      bindings.set(candidate, { admission, run: context => binding.request(invocation.args as Args, context) });
      return candidate;
    },
  };
}

/** The caller supplies the current candidates from real owners. Unknown or ambiguous input cannot fall through. */
export function executeCommand(candidates: readonly CommandCandidate[], input: unknown): Promise<CommandResult> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return Promise.resolve({ kind: 'invalid' });
  const request = input as Record<string, unknown>;
  if (
    typeof request.id !== 'string' ||
    !Object.hasOwn(request, 'id') ||
    Object.keys(request).length !== 3 ||
    !Object.hasOwn(request, 'args') ||
    !Object.hasOwn(request, 'scope')
  ) {
    return Promise.resolve({ kind: 'invalid' });
  }
  const identified = candidates.filter(candidate => candidate.invocation.id === request.id);
  if (!identified.length) return Promise.resolve({ kind: 'unknown' });
  const matching = identified.filter(
    candidate => sameValues(candidate.invocation.scope, request.scope) && sameValues(candidate.invocation.args, request.args),
  );
  return matching.length === 1 ? matching[0].request() : Promise.resolve({ kind: 'invalid' });
}
