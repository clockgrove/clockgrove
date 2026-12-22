import {
  EventsError,
  type EventsOptions,
  InMemoryWebhookSubscriptionStore,
  type WebhookSubscriptionRecord,
} from "@modelcontextprotocol/server/ext/events";
import { decodeJwt } from "jose";
import { now } from "./clock.js";
import { readVisitorEvents } from "./visitor-event-read.js";
import type { WorldMcpApplication } from "./world-mcp-commands.js";

// Keep one lease within Workers' 30s waitUntil window, leaving 5s to finish delivery.
const leaseMs = 25_000;
const leases = new InMemoryWebhookSubscriptionStore();
const bindings = new WeakMap<WebhookSubscriptionRecord, string>();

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
) {
  let current: WebhookSubscriptionRecord | undefined;
  let visitorCursor: string | undefined;
  // Only compare cursors minted by the runtime after it verified the client's cursor.
  // A renewal can start its next check from null, even though the lease is already bound.
  function checked(cursor: string) {
    visitorCursor ??= cursor;
    if (current && decodeJwt(cursor).sub !== decodeJwt(visitorCursor).sub)
      throw new EventsError("forbidden", "Visitor changed");
  }
  const authorize = (record: WebhookSubscriptionRecord, cursor: string) =>
    readVisitorEvents(
      (request) => application.fetch(request),
      credential,
      record.arguments as Record<string, string>,
      record.name,
      cursor,
      1,
    );
  const active = async (id: string) => {
    const record = await leases.get(id);
    return !current || current === record ? record : undefined;
  };
  const options: EventsOptions = {
    getPrincipal: () => subscriber.principalId,
    webhookTtlMs: leaseMs,
    // A later check or a client resuming from its cursor can replay a missed notification.
    webhookRetryDelaysMs: [],
    webhookStore: {
      get: active,
      listByName: (name) => leases.listByName(name),
      async put(record) {
        // The SDK checks replay before creating a lease, but skips that check on renewal.
        const prior = await leases.get(record.id);
        if (prior && visitorCursor) throw new EventsError("forbidden", "Lease changed");
        const cursor = prior ? bindings.get(prior) : visitorCursor;
        if (!cursor) throw new EventsError("forbidden", "Missing visitor binding");
        await authorize(record, cursor);
        if ((await leases.get(record.id)) !== prior)
          throw new EventsError("forbidden", "Lease changed");
        bindings.set(record, cursor);
        await leases.put(record);
        current = record;
        visitorCursor = cursor;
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
      // SDK verification precedes put. Queued deliveries may outlive the original check.
      if (current) {
        try {
          if (!visitorCursor) return { status: 410, body: "" };
          await authorize(current, visitorCursor);
        } catch {
          return { status: 410, body: "" };
        }
        if (!(await active(current.id)) || current.expiresAt <= now())
          return { status: 410, body: "" };
      }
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
  return { options, checked };
}
