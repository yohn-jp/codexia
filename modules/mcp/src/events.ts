import type { McpEventHost } from '@codexia/contracts';
import { EventsError, EventsExtension, WEBHOOK_SUBSCRIPTION_ID_HEADER, type WebhookSender } from '@modelcontextprotocol/server/ext/events';
import { nodeWebhookSender } from '@modelcontextprotocol/server/ext/events/node';
import { z } from 'zod/v4';

export const CHANGESET_STATUS_EVENT = 'changeset.status_changed';

const SUBSCRIPTION_TTL_MS = 60 * 60 * 1000;
const POLL_INTERVAL_MS = 5_000;
/** How far back each pass reads: a transition committed after a later read is still seen. */
const CHANGE_WINDOW_MS = 60_000;

const payloadSchema = z.strictObject({
  project_id: z.string(),
  change_set_id: z.string(),
  version: z.number().int(),
  status: z.string(),
});

export interface ChangeSetEvents {
  readonly extension: EventsExtension;
  /** One pass over current subscriptions. The timer runs it; tests call it directly. */
  poll(): Promise<void>;
  dispose(): void;
}

interface Subscriber {
  readonly projectId: string;
  readonly createdAt: number;
  readonly sent: Set<string>;
}

/**
 * ChangeSet status events over the SDK's Events extension (MCP-OAUTH.sdoc). The host owns stored subscriptions,
 * current authorization and ChangeSet state; the SDK owns verification, signing, SSRF refusal and retries.
 */
export function createChangeSetEvents(
  host: McpEventHost,
  options: { sender?: WebhookSender; pollIntervalMs?: number } = {},
): ChangeSetEvents {
  const send = options.sender ?? nodeWebhookSender();
  const subscribers = new Map<string, Subscriber>();
  const extension = new EventsExtension({
    webhookTtlMs: SUBSCRIPTION_TTL_MS,
    webhookStore: host.subscriptions,
    // Every event POST, retries included, is sent only while the subscriber is still authorized.
    webhookSender: async request => {
      const body = JSON.parse(request.body) as { eventId?: unknown };
      if (typeof body.eventId === 'string') {
        const record = await host.subscriptions.get(request.headers[WEBHOOK_SUBSCRIPTION_ID_HEADER] ?? '');
        if (!record || !(await host.projectFor(record.principal))) return { status: 410, body: '' };
      }
      return send(request);
    },
    getPrincipal: async ctx => {
      const principal = ctx.http?.authInfo?.extra?.principal as (() => Promise<string | null>) | undefined;
      return (await principal?.()) ?? null;
    },
  });
  const changed = extension.registerEvent(CHANGESET_STATUS_EVENT, {
    description:
      'A proposal or Knowledge ChangeSet in the connected project changed status. Deliveries are not replayed: read list_change_sets or get_change_set to recover missed changes.',
    inputSchema: z.strictObject({}),
    payloadSchema,
    emitOnly: true,
    replay: false,
    match: (ctx, event) => {
      const subscriber = subscribers.get(ctx.subscriptionId);
      const eventId = event.eventId as string;
      if (
        !subscriber ||
        subscriber.projectId !== event.data.project_id ||
        Date.parse(event.timestamp as string) < subscriber.createdAt ||
        subscriber.sent.has(eventId)
      )
        return false;
      subscriber.sent.add(eventId);
      return true;
    },
  });

  async function poll(): Promise<void> {
    const live = new Set<string>();
    const projects = new Set<string>();
    for await (const record of host.subscriptions.listByName(CHANGESET_STATUS_EVENT)) {
      // The SDK removes expired records when it next reads them.
      if (record.expiresAt <= Date.now()) continue;
      const projectId = await host.projectFor(record.principal);
      if (!projectId) {
        await changed.terminate(new EventsError('forbidden', 'Subscription is no longer authorized'), { subscriptionId: record.id });
        continue;
      }
      live.add(record.id);
      projects.add(projectId);
      const known = subscribers.get(record.id);
      if (known?.createdAt !== record.createdAt) subscribers.set(record.id, { projectId, createdAt: record.createdAt, sent: new Set() });
    }
    for (const id of subscribers.keys()) if (!live.has(id)) subscribers.delete(id);
    const current = new Set<string>();
    for (const projectId of projects) {
      for (const change of await host.recentChanges(projectId, CHANGE_WINDOW_MS)) {
        const eventId = `${change.id}:${change.status}`;
        current.add(eventId);
        await changed.emit({
          eventId,
          timestamp: change.occurredAt,
          data: { project_id: projectId, change_set_id: change.id, version: change.version, status: change.status },
        });
      }
    }
    for (const { sent } of subscribers.values()) for (const eventId of sent) if (!current.has(eventId)) sent.delete(eventId);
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
  return { extension, poll, dispose: () => clearInterval(timer) };
}
