/** UI commands carry explicit scalar identifiers, not arbitrary DOM references or business state. */
type CommandValues = Readonly<Record<string, string | number | boolean | null>>;

export interface CommandInvocation {
  readonly id: string;
  readonly scope: CommandValues;
  readonly args: CommandValues;
}

export type CommandAdmission = { kind: 'available' } | { kind: 'stale' | 'blocked' | 'busy'; reason: string };
export type CommandResult =
  | { kind: 'requested' | 'refused' | 'unknown' | 'invalid' }
  | Exclude<CommandAdmission, { kind: 'available' }>
  | { kind: 'failed'; error: unknown };

export interface CommandCandidate {
  readonly invocation: CommandInvocation;
  readonly label: string;
  admission(): CommandAdmission;
  request(): Promise<CommandResult>;
}

interface CommandBinding<Args extends CommandValues> {
  /** The existing CTRL identifier; typed args distinguish semantics where one CTRL groups them. */
  id: string;
  scope: CommandValues;
  args: Args;
  label: string;
  isCurrent(): boolean;
  /** The existing owner's availability/validation, not a second business guard. */
  blocked(): string | null;
  /** Only request the handler. Confirmation, receipt and unknown outcomes stay with the actual owner. */
  request(args: Args): boolean | void | Promise<boolean> | Promise<void>;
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
export function createCommandGate() {
  const pending = new Set<string>();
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
      return {
        invocation,
        label: binding.label,
        admission,
        async request() {
          try {
            // The owner's reactive projection supplies display availability. This transient gate is only for dispatch.
            if (pending.has(key)) return { kind: 'busy', reason: '同じ操作を処理中です。' };
            const status = admission();
            if (status.kind !== 'available') return status;
            pending.add(key);
            try {
              return { kind: (await binding.request(invocation.args as Args)) === false ? 'refused' : 'requested' };
            } finally {
              pending.delete(key);
            }
          } catch (error) {
            return { kind: 'failed', error };
          }
        },
      };
    },
  };
}

/** The caller supplies the current candidates from real owners. Unknown or ambiguous input cannot fall through. */
export function executeCommand(candidates: readonly CommandCandidate[], input: unknown): Promise<CommandResult> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return Promise.resolve({ kind: 'invalid' });
  const request = input as Record<string, unknown>;
  if (
    typeof request.id !== 'string' ||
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
