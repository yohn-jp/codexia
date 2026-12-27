import type { McpEventHost } from '@codexia/contracts';
import { EventsError, EventsExtension, WEBHOOK_SUBSCRIPTION_ID_HEADER, type WebhookSender } from '@modelcontextprotocol/server/ext/events';
import { nodeWebhookSender } from '@modelcontextprotocol/server/ext/events/node';
import { z } from 'zod/v4';
import { nativeChangeSetSummary, proposalSummary } from './tools/change-sets.js';

export const CHANGESET_STATUS_EVENT = 'changeset.status_changed';

const SUBSCRIPTION_TTL_MS = 60 * 60 * 1000;
const POLL_INTERVAL_MS = 5_000;

const payloadSchema = z.strictObject({
  project_id: z.string(),
  change_set_id: z.string(),
  kind: z.string(),
  status: z.string(),
  /** Only where get_change_set reports one. */
  version: z.number().int().optional(),
});

export interface ChangeSetEvents {
  readonly extension: EventsExtension;
  /** One pass over current subscriptions. The timer runs it; tests call it directly. */
  poll(): Promise<void>;
  dispose(): void;
}

type Change = z.infer<typeof payloadSchema>;

interface Subscriber {
  readonly projectId: string;
  /** Status of every ChangeSet as last reported or as it stood when the subscription started. */
  readonly known: Map<string, string>;
  /** Event IDs of this pass not yet handed to this subscription. */
  readonly due: Set<string>;
  /** Set once a pass found the stored record, so that its later absence releases this state. */
  stored?: boolean;
}

/** The rows list_change_sets returns, keyed by the ID get_change_set accepts. */
async function readChanges(host: McpEventHost, projectId: string): Promise<Change[]> {
  const { proposals, changeSets } = await host.readChangeSets(projectId);
  const rows: (Record<string, unknown> | undefined)[] = [
    ...proposals.map(status => {
      try {
        return proposalSummary(status);
      } catch {
        // list_change_sets reports this record as invalid; it must not hold back the others.
        return undefined;
      }
    }),
    ...changeSets.map(changeSet => {
      const summary = nativeChangeSetSummary(changeSet);
      return summary && { ...summary, version: (changeSet as { version?: unknown }).version };
    }),
  ];
  return rows.flatMap(row => {
    if (!row) return [];
    const { change_set_id, kind, status, version } = row;
    const parsed = payloadSchema.safeParse({
      project_id: projectId,
      change_set_id,
      kind,
      status,
      ...(typeof version === 'number' ? { version } : {}),
    });
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * ChangeSet status events over the SDK's Events extension (MCP-OAUTH.sdoc). The host owns stored subscriptions,
 * current authorization and ChangeSet reads; the SDK owns verification, signing, SSRF refusal and retries.
 */
export function createChangeSetEvents(
  host: McpEventHost,
  options: { sender?: WebhookSender; pollIntervalMs?: number; signal?: AbortSignal } = {},
): ChangeSetEvents {
  const send = options.sender ?? nodeWebhookSender();
  const stopped = new AbortController();
  const stop = options.signal ? AbortSignal.any([options.signal, stopped.signal]) : stopped.signal;
  const subscribers = new Map<string, Subscriber>();

  async function baseline(projectId: string): Promise<Subscriber> {
    const known = new Map((await readChanges(host, projectId)).map(change => [change.change_set_id, change.status]));
    return { projectId, known, due: new Set() };
  }

  const extension = new EventsExtension({
    webhookTtlMs: SUBSCRIPTION_TTL_MS,
    webhookStore: host.subscriptions,
    // Every POST, retries included, passes here. Besides callback verification, only the data-free
    // `terminated` envelope leaves once the subscriber lost access to the project.
    webhookSender: async request => {
      if (stop.aborted) return { status: 410, body: '' };
      const body = JSON.parse(request.body) as { type?: unknown; data?: { project_id?: unknown } };
      if (body.type !== 'verification' && body.type !== 'terminated') {
        const record = await host.subscriptions.get(request.headers[WEBHOOK_SUBSCRIPTION_ID_HEADER] ?? '');
        const projectId = record && (await host.projectFor(record.principal));
        if (!projectId || projectId !== body.data?.project_id || stop.aborted) return { status: 410, body: '' };
      }
      return send({ ...request, signal: AbortSignal.any([request.signal, stop]) });
    },
    getPrincipal: async ctx => {
      const principal = ctx.http?.authInfo?.extra?.principal as (() => Promise<string | null>) | undefined;
      return (await principal?.()) ?? null;
    },
  });
  const changed = extension.registerEvent(CHANGESET_STATUS_EVENT, {
    description:
      'A change set in the connected project, as listed by list_change_sets, changed status. Deliveries are not replayed: read list_change_sets or get_change_set to recover missed changes.',
    inputSchema: z.strictObject({}),
    payloadSchema,
    emitOnly: true,
    replay: false,
    onSubscribe: async ctx => {
      const projectId = ctx.principal ? await host.projectFor(ctx.principal) : undefined;
      if (!projectId) throw new EventsError('forbidden', 'Subscription is not authorized');
      subscribers.set(ctx.subscriptionId, await baseline(projectId));
    },
    onUnsubscribe: ctx => void subscribers.delete(ctx.subscriptionId),
    match: (ctx, event) => {
      const subscriber = subscribers.get(ctx.subscriptionId);
      return subscriber?.projectId === event.data.project_id && subscriber.due.delete(event.eventId as string);
    },
  });

  async function poll(): Promise<void> {
    const projects = new Map<string, Subscriber[]>();
    const gone = new Set([...subscribers].filter(([, subscriber]) => subscriber.stored).map(([id]) => id));
    for await (const record of host.subscriptions.listByName(CHANGESET_STATUS_EVENT)) {
      // The SDK removes expired records when it next reads them.
      if (record.expiresAt <= Date.now()) continue;
      gone.delete(record.id);
      const projectId = await host.projectFor(record.principal);
      if (!projectId) {
        subscribers.delete(record.id);
        await changed.terminate(new EventsError('forbidden', 'Subscription is no longer authorized'), { subscriptionId: record.id });
        continue;
      }
      let subscriber = subscribers.get(record.id);
      // A subscription stored before this process started has no baseline yet.
      if (!subscriber) {
        subscriber = await baseline(projectId);
        subscribers.set(record.id, subscriber);
      }
      subscriber.stored = true;
      projects.set(projectId, [...(projects.get(projectId) ?? []), subscriber]);
    }
    // Expired records leave the store without an unsubscribe.
    for (const id of gone) subscribers.delete(id);
    for (const [projectId, watching] of projects) {
      const events = new Map<string, Change>();
      for (const change of await readChanges(host, projectId)) {
        const eventId = `${change.change_set_id}:${change.status}`;
        for (const subscriber of watching) {
          if (subscriber.known.get(change.change_set_id) === change.status) continue;
          subscriber.known.set(change.change_set_id, change.status);
          subscriber.due.add(eventId);
          events.set(eventId, change);
        }
      }
      for (const [eventId, data] of events) {
        if (stop.aborted) return;
        await changed.emit({ eventId, timestamp: new Date().toISOString(), data });
      }
    }
  }

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    // Delivery never touches saving or approval; a failed pass is retried by the next one.
    poll()
      .catch(() => console.error('Codexia MCP event delivery pass failed.'))
      .finally(() => {
        running = false;
      });
  }, options.pollIntervalMs ?? POLL_INTERVAL_MS);
  timer.unref();
  stop.addEventListener('abort', () => clearInterval(timer), { once: true });
  return { extension, poll, dispose: () => stopped.abort() };
}
