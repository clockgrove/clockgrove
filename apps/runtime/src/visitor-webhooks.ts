import {
  EventsError,
  type EventsOptions,
  type WebhookSender,
  type WebhookSubscriptionRecord,
} from "@modelcontextprotocol/server/ext/events";
import { decodeJwt } from "jose";
import { now, toPlatform } from "./clock.js";
import { readVisitorEvents } from "./visitor-event-read.js";
import type { WorldMcpApplication } from "./world-mcp-commands.js";

// Keep one lease within Workers' 30s waitUntil window, leaving 5s to finish delivery.
const leaseMs = 25_000;

export interface VisitorLease {
  record: WebhookSubscriptionRecord;
  cursor: string;
  generation: string;
}

export interface VisitorLeaseOwner {
  readVisitorLease(): Promise<VisitorLease | undefined>;
  replaceVisitorLease(expected: string | undefined, next?: VisitorLease): Promise<boolean>;
}

export interface ClientSending {
  /** The HTTPS origins the deployment names (`CLIENT_ORIGINS`). */
  clientOrigins: ReadonlySet<string> | undefined;
  readBody: (response: Response) => Promise<{ text: string }>;
}
export interface Subscriber extends ClientSending {
  principalId: string;
}

/** Whether `url` is an HTTPS address on an origin the operator listed. */
export function listed(origins: ReadonlySet<string> | undefined, url: string): boolean {
  const target = new URL(url);
  return (
    target.protocol === "https:" &&
    !target.username &&
    !target.password &&
    origins?.has(target.origin) === true
  );
}

/** Posts only to operator-configured HTTPS clients, over the Worker's public fetch binding. */
export function clientSender({ clientOrigins, readBody }: ClientSending): WebhookSender {
  return async ({ url, headers, body, signal }) => {
    if (!listed(clientOrigins, url)) return { error: "connection_refused" };
    const timeout = AbortSignal.timeout(5000);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.any([timeout, signal]),
      });
      return { status: response.status, body: (await readBody(response)).text };
    } catch {
      return { error: timeout.aborted ? "timeout" : "connection_refused" };
    }
  };
}

/** Each exchange has its own SDK instance. On renewal only the new request may keep delivering. */
export function visitorWebhooks(
  application: WorldMcpApplication,
  credential: string,
  subscriber: Subscriber,
) {
  // The SDK reads before creating, renewing or deleting. Never let an old exchange
  // adopt a replacement generation, even if a delayed check races a renewal.
  let observed: VisitorLease | undefined;
  let current: VisitorLease | undefined;
  function owner(id: string) {
    const leaseOwner = application.visitorLeaseOwner?.(id);
    if (!leaseOwner) throw new EventsError("forbidden", "Webhook unavailable");
    return leaseOwner;
  }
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
    const lease = await owner(id).readVisitorLease();
    if (current && current.generation !== lease?.generation) return undefined;
    observed = lease;
    return lease?.record;
  };
  const options: EventsOptions = {
    getPrincipal: () => subscriber.principalId,
    webhookTtlMs: leaseMs,
    // A later check or a client resuming from its cursor can replay a missed notification.
    webhookRetryDelaysMs: [],
    webhookStore: {
      get: active,
      // Check-based subscriptions have one watched record per SDK exchange.
      async *listByName(name) {
        if (current?.record.name === name && (await active(current.record.id)))
          yield current.record;
      },
      async put(record) {
        // Creation binds the initial replay. Renewal skips replay and inherits its binding.
        if (observed && visitorCursor) throw new EventsError("forbidden", "Lease changed");
        const cursor = visitorCursor ?? observed?.cursor;
        if (!cursor) throw new EventsError("forbidden", "Missing visitor binding");
        const expected = observed?.generation;
        await authorize(record, cursor);
        const next = { record, cursor, generation: crypto.randomUUID() };
        if (!(await owner(record.id).replaceVisitorLease(expected, next)))
          throw new EventsError("forbidden", "Lease changed");
        current = next;
        observed = next;
        visitorCursor = cursor;
        application.retainWebhookLease?.(
          new Promise<void>((resolve) =>
            setTimeout(resolve, Math.max(0, record.expiresAt - toPlatform(now())) + 1000),
          ),
        );
      },
      async delete(id) {
        const expected = current ?? observed;
        if (!expected || expected.record.id !== id) return false;
        const deleted = await owner(id).replaceVisitorLease(expected.generation);
        if (deleted) observed = undefined;
        return deleted;
      },
    },
    async webhookSender(request) {
      // SDK verification precedes put. Queued deliveries may outlive the original check.
      if (current && listed(subscriber.clientOrigins, request.url)) {
        try {
          await authorize(current.record, current.cursor);
        } catch {
          return { status: 410, body: "" };
        }
        if (!(await active(current.record.id)) || current.record.expiresAt <= toPlatform(now()))
          return { status: 410, body: "" };
      }
      return clientSender(subscriber)(request);
    },
  };
  return { options, checked };
}
