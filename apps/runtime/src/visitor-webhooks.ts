import {
  type EventsOptions,
  InMemoryWebhookSubscriptionStore,
  type WebhookSubscriptionRecord,
} from "@modelcontextprotocol/server/ext/events";
import { now } from "./clock.js";
import { readVisitorEvents } from "./visitor-event-read.js";
import type { WorldMcpApplication } from "./world-mcp-commands.js";

// Keep one lease within Workers' 30s waitUntil window, leaving 5s to finish delivery.
const leaseMs = 25_000;
const leases = new InMemoryWebhookSubscriptionStore();

export interface Subscriber {
  principalId: string;
  clientOrigins: ReadonlySet<string> | undefined;
  readBody: (response: Response) => Promise<{ text: string }>;
}

/** Each exchange has its own SDK instance. On renewal only the new request may keep delivering. */
export function visitorWebhooks(
  application: WorldMcpApplication,
  credential: string,
  subscriber: Subscriber,
): EventsOptions {
  let current: WebhookSubscriptionRecord | undefined;
  const active = async (id: string) => {
    const record = await leases.get(id);
    return !current || current === record ? record : undefined;
  };
  return {
    getPrincipal: () => subscriber.principalId,
    webhookTtlMs: leaseMs,
    // A later check or a client resuming from its cursor can replay a missed notification.
    webhookRetryDelaysMs: [],
    webhookStore: {
      get: active,
      listByName: (name) => leases.listByName(name),
      async put(record) {
        if (await leases.get(record.id)) {
          // The SDK resumes a refresh without the initial check it runs on creation.
          await readVisitorEvents(
            (request) => application.fetch(request),
            credential,
            record.arguments as Record<string, string>,
            record.name,
            null,
            1,
          );
        }
        await leases.put(record);
        current = record;
        application.retainWebhookLease?.(
          new Promise<void>((resolve) =>
            setTimeout(resolve, Math.max(0, record.expiresAt - now()) + 1000),
          ).then(async () => {
            if (await active(record.id)) await leases.delete(record.id);
          }),
        );
      },
      async delete(id) {
        return (await active(id)) !== undefined && leases.delete(id);
      },
    },
    async webhookSender({ url, headers, body, signal }) {
      const target = new URL(url);
      // Only operator-configured HTTPS clients over the Worker's public fetch binding.
      if (
        target.protocol !== "https:" ||
        target.username ||
        target.password ||
        !subscriber.clientOrigins?.has(target.origin)
      )
        return { error: "connection_refused" };
      if (current && !(await active(current.id))) return { status: 410, body: "" };
      const timeout = AbortSignal.timeout(5000);
      try {
        const response = await fetch(target, {
          method: "POST",
          headers,
          body,
          redirect: "manual",
          signal: AbortSignal.any([timeout, signal]),
        });
        return { status: response.status, body: (await subscriber.readBody(response)).text };
      } catch {
        return { error: timeout.aborted ? "timeout" : "connection_refused" };
      }
    },
  };
}
