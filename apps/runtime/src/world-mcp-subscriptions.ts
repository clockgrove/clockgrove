import { AsyncLocalStorage } from "node:async_hooks";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { inspectorEventCheck } from "@clockgrove/persistence";
import type { fromJsonSchema } from "@modelcontextprotocol/server";
import {
  type CheckEventDefinition,
  EventsError,
  EventsExtension,
  InMemoryWebhookSubscriptionStore,
  WEBHOOK_SUBSCRIPTION_ID_HEADER,
  type WebhookSender,
  type WebhookSubscriptionRecord,
} from "@modelcontextprotocol/server/ext/events";
import { now, toPlatform } from "./clock.js";

type Schema = ReturnType<typeof fromJsonSchema>;

// Concurrent management requests share the principal's SDK but never a candidate bearer.
export const webhookCredentials = new AsyncLocalStorage<string>();

export function webhookCredential() {
  const credential = webhookCredentials.getStore();
  if (!credential) throw new EventsError("forbidden", "Missing credential");
  return credential;
}

interface Authority {
  credential: string;
  renew(): Promise<void>;
  pending: Map<string, () => Promise<boolean>>;
}

// Match the SDK's 10,000 held and ten in-flight messages per subscription. Filtered
// and abandoned occurrences may never reach the sender. Evicted checks fail closed.
const pendingLimit = 10_010;
const occurrence = (event: { eventId: string; data: unknown }) =>
  sha256Hex(canonicalBytes([event.eventId, event.data]));

class Leases extends InMemoryWebhookSubscriptionStore {
  readonly active = new Map<string, Authority>();

  override async put(record: WebhookSubscriptionRecord) {
    const authority = this.active.get(record.id);
    if (!authority) throw new EventsError("forbidden", "No active subscription");
    // On refresh the SDK skips the initial check. Authorize the candidate bearer
    // before replacing only this lease's credential, preserving its live cursor.
    const candidate = webhookCredential();
    if (await this.get(record.id)) await authority.renew();
    if (this.active.get(record.id) !== authority)
      throw new EventsError("forbidden", "Lease changed");
    authority.credential = candidate;
    await super.put(record);
  }

  sender(send: WebhookSender): WebhookSender {
    return async (request) => {
      const body = JSON.parse(request.body);
      if (body.type === "verification" || body.type === "terminated") return send(request);
      const id = request.headers[WEBHOOK_SUBSCRIPTION_ID_HEADER];
      const refused = { status: 410, body: "" };
      if (!id) return refused;
      const authority = this.active.get(id);
      const record = await this.get(id);
      if (!authority || !record) return refused;
      const credential = authority.credential;
      try {
        if (body.type === "gap") {
          await webhookCredentials.run(credential, authority.renew);
        } else {
          const key = occurrence(body);
          const visible = authority.pending.get(key);
          authority.pending.delete(key);
          if (!visible || !(await webhookCredentials.run(credential, visible))) return refused;
        }
      } catch {
        return refused;
      }
      if (
        request.signal.aborted ||
        record.expiresAt <= toPlatform(now()) ||
        this.active.get(id) !== authority ||
        credential !== authority.credential
      )
        return refused;
      return send(request);
    };
  }
}

export interface WebhookDelivery {
  checkIntervalMs?: number;
  principal: string;
  send: WebhookSender;
}

export class WorldEvents extends EventsExtension {
  private readonly leases: Leases;

  constructor(delivery?: WebhookDelivery) {
    const leases = new Leases();
    super({
      // 240 reads an hour for each kind followed, of the allowance for checks (02_authority.sql).
      checkIntervalMs: delivery?.checkIntervalMs ?? 15_000,
      defaultNextPollMs: 15_000,
      ...(delivery && {
        getPrincipal: () => delivery.principal,
        webhookSender: leases.sender(delivery.send),
        webhookStore: leases,
        // Bound a lease to an hour even when the original credential lasts longer.
        webhookTtlMs: 60 * 60 * 1000,
        // No retries of an old payload after the authority that produced it may have changed.
        webhookRetryDelaysMs: [],
      }),
    });
    this.leases = leases;
  }

  registerCheck<I extends Schema, P extends Schema>(
    name: string,
    stated: CheckEventDefinition<I, P>,
  ) {
    const definition: CheckEventDefinition<I, P> = {
      ...stated,
      check: (...asked) => inspectorEventCheck.run(true, () => stated.check(...asked)),
    };
    this.registerEvent(name, {
      ...definition,
      onSubscribe: (ctx, args) => {
        if (ctx.mode !== "webhook") return;
        const authority: Authority = {
          credential: webhookCredential(),
          renew: async () => {
            await definition.check(ctx, args, null);
          },
          pending: new Map(),
        };
        this.leases.active.set(ctx.subscriptionId, authority);
        ctx.signal.addEventListener(
          "abort",
          () => {
            if (this.leases.active.get(ctx.subscriptionId) === authority)
              this.leases.active.delete(ctx.subscriptionId);
          },
          { once: true },
        );
      },
      check: async (ctx, args, cursor) => {
        if (ctx.mode !== "webhook") return definition.check(ctx, args, cursor);
        const authority = this.leases.active.get(ctx.subscriptionId);
        if (!authority) throw new EventsError("forbidden", "No active subscription");
        const read = () => definition.check(ctx, args, cursor);
        const result = await webhookCredentials.run(authority.credential, read);
        // Replay the exact source window at dispatch. A read that succeeds but
        // now redacts the occurrence must not authorize its earlier projection.
        for (const event of result.events) {
          const key = occurrence(event);
          authority.pending.set(key, async () =>
            (await read()).events.some((item) => occurrence(item) === key),
          );
          if (authority.pending.size > pendingLimit)
            authority.pending.delete(authority.pending.keys().next().value!);
        }
        return result;
      },
    });
  }
}
