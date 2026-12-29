import type { HttpContribution, LocalInference, ModuleActionContext } from '@codexia/contracts';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { actionClientFromContext } from './api-client.js';
import type { ChangeSetEvents } from './events.js';
import { isMcpStrict } from './protocol-version.js';
import { createCodexiaMcpServer } from './tools.js';

export interface McpHttpOptions {
  /** Override the protocol cutoff in focused tests. Production follows the fixed migration date. */
  strict?: boolean;
  /** Clock seam for boundary tests. */
  now?: () => number;
  /** Advertised on protocol 2026-07-28 and later when the host can deliver events. */
  events?: ChangeSetEvents;
}

function handlerFor(context: ModuleActionContext, strict: boolean, localInference?: LocalInference, events?: ChangeSetEvents) {
  return createMcpHandler(() => createCodexiaMcpServer(actionClientFromContext(context), localInference, events?.extension), {
    legacy: strict ? 'reject' : 'stateless',
  });
}

/** The host performs project selection and authorization before this SDK-owned HTTP boundary. */
export function createMcpHttpContribution(options: McpHttpOptions = {}): HttpContribution {
  return {
    id: 'streamable',
    path: 'streamable',
    methods: ['GET', 'POST', 'DELETE'],
    access: 'owner',
    effect: 'propose',
    async handle(request, context, localInference) {
      const relay: LocalInference | undefined = localInference
        ? (input, signal, progress) => localInference(input, AbortSignal.any([context.signal, signal]), progress)
        : undefined;
      const handler = handlerFor(context, options.strict ?? isMcpStrict((options.now ?? Date.now)()), relay, options.events);
      // Events takes its subscriber from the host's admission; no token is passed on or stored.
      const principal = context.eventPrincipal?.bind(context);
      const authorizeResult = context.authorizeResult?.bind(context);
      return handler.fetch(
        request,
        principal || authorizeResult
          ? {
              authInfo: {
                token: '',
                clientId: '',
                scopes: [],
                extra: { principal, authorizeResult, projectSelectionRequired: context.projectSelectionRequired },
              },
            }
          : undefined,
      );
    },
  };
}
