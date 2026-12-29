import { type ActionResult, ContractError, type ModuleAction, type ModuleContext, type ValueSchema } from '@codexia/contracts';
import { z } from 'zod/v4';

export interface ModuleActionOptions {
  authorOnly?: ModuleAction['authorOnly'];
  failureCode?: string;
  job?: ModuleAction['job'];
  outputSchema?: ValueSchema;
  retryable?: boolean;
}

export function moduleActionInputError(message: string): TypeError {
  return Object.assign(new TypeError(message), { code: 'invalid_input' });
}

export function parseRecord(value: unknown, label = 'input', errorCode?: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const error = new TypeError(`${label} must be an object`);
    if (errorCode) Object.assign(error, { code: errorCode });
    throw error;
  }
  return value as Record<string, unknown>;
}

/** One declaration drives both runtime validation and the JSON Schema that MCP returns. */
export function declaredInput<T extends z.ZodType>(schema: T, label = 'input'): ValueSchema<z.output<T>> {
  return {
    parse(value) {
      // Core host actions reach the runtime without defineModuleAction, so the input error code belongs here.
      return validateModuleActionInput(() => {
        const result = schema.safeParse(parseRecord(value, label));
        if (result.success) return result.data;
        const issues = result.error.issues.map(issue => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message));
        throw new TypeError([...new Set(issues)].join('; '));
      });
    },
    toJSONSchema: () => z.toJSONSchema(schema, { io: 'input' }),
  };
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

export function validateModuleActionInput<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof ContractError || (error instanceof TypeError && !errorCode(error))) throw moduleActionInputError(error.message);
    throw error;
  }
}

export function defineModuleAction(
  id: string,
  effect: ModuleAction['effect'],
  input: ValueSchema | ((value: unknown) => unknown),
  invoke: ModuleAction['invoke'],
  options: ModuleActionOptions = {},
): ModuleAction {
  const inputSchema = typeof input === 'function' ? { parse: input } : input;
  const { failureCode } = options;

  return {
    id,
    effect,
    ...(options.authorOnly ? { authorOnly: options.authorOnly } : {}),
    inputSchema: {
      parse(value) {
        return validateModuleActionInput(() => inputSchema.parse(value));
      },
      ...(inputSchema.toJSONSchema ? { toJSONSchema: () => inputSchema.toJSONSchema?.() as object } : {}),
    },
    outputSchema: options.outputSchema ?? objectOutputSchema,
    ...(options.job ? { job: options.job } : {}),
    async invoke(value, context) {
      if (!failureCode) return invoke(value, context);
      try {
        return await invoke(value, context);
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        const code = errorCode(error) ?? failureCode;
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
