import type { ActionResult, ModuleAction, ModuleContext, ValueSchema } from '@codexia/contracts';

export interface ModuleActionOptions {
  authorOnly?: ModuleAction['authorOnly'];
  failureCode?: string;
  job?: ModuleAction['job'];
  outputSchema?: ValueSchema;
  retryable?: boolean;
}

export function parseRecord(value: unknown, label = 'input', errorCode?: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const error = new TypeError(`${label} must be an object`);
    if (errorCode) Object.assign(error, { code: errorCode });
    throw error;
  }
  return value as Record<string, unknown>;
}

const objectOutputSchema: ValueSchema = {
  parse(value) {
    return parseRecord(value, 'action output');
  },
};

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? String((error as { code: string }).code)
    : undefined;
}

export function defineModuleAction(
  id: string,
  effect: ModuleAction['effect'],
  input: ValueSchema | ((value: unknown) => unknown),
  invoke: ModuleAction['invoke'],
  options: ModuleActionOptions = {},
): ModuleAction {
  const inputSchema = typeof input === 'function' ? { parse: input } : input;

  return {
    id,
    effect,
    ...(options.authorOnly ? { authorOnly: options.authorOnly } : {}),
    inputSchema: {
      parse(value) {
        try {
          return inputSchema.parse(value);
        } catch (error) {
          if (error instanceof TypeError && !errorCode(error)) Object.assign(error, { code: 'invalid_input' });
          throw error;
        }
      },
    },
    outputSchema: options.outputSchema ?? objectOutputSchema,
    ...(options.job ? { job: options.job } : {}),
    async invoke(value, context) {
      if (!options.failureCode) {
        try {
          return await invoke(value, context);
        } catch (error) {
          if (error instanceof TypeError && !errorCode(error)) Object.assign(error, { code: 'invalid_input' });
          throw error;
        }
      }
      try {
        return await invoke(value, context);
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        const code = errorCode(error) ?? (cause instanceof TypeError ? 'invalid_input' : (options.failureCode ?? 'module_action_failed'));
        const retryable =
          options.retryable ?? Boolean(error && typeof error === 'object' && (error as { retryable?: unknown }).retryable === true);
        const result: ActionResult = {
          ok: false,
          snapshot: context.reader.snapshot,
          error: { code, message: cause.message.slice(0, 512), retryable },
        };
        return result;
      }
    },
  };
}

export async function withModuleCapability<TCapability, TResult>(
  moduleContext: Pick<ModuleContext, 'acquireCapability'>,
  capabilityId: string,
  signal: AbortSignal,
  callback: (capability: TCapability) => Promise<TResult>,
  options: { onAcquireError?: (error: unknown) => Error } = {},
): Promise<TResult> {
  if (signal.aborted) throw signal.reason ?? Object.assign(new Error('Module capability request was cancelled'), { code: 'job_cancelled' });

  let lease: { value: TCapability; release(): Promise<void> };
  try {
    lease = await moduleContext.acquireCapability<TCapability>(capabilityId);
  } catch (error) {
    if (options.onAcquireError) throw options.onAcquireError(error);
    throw error;
  }

  try {
    return await callback(lease.value);
  } finally {
    await lease.release();
  }
}
