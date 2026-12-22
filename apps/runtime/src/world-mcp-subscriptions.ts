import type { fromJsonSchema } from "@modelcontextprotocol/server";
import {
  type CheckEventDefinition,
  EventsError,
  EventsExtension,
  InMemoryWebhookSubscriptionStore,
  type WebhookSender,
  type WebhookSubscriptionRecord,
} from "@modelcontextprotocol/server/ext/events";

type Schema = ReturnType<typeof fromJsonSchema>;

// A fresh SDK subscription checks its source before put(). A refresh skips that check,
// so repeat the very same authorized read without advancing the subscription cursor.
class Leases extends InMemoryWebhookSubscriptionStore {
  readonly renew = new Map<string, () => Promise<void>>();

  override async put(record: WebhookSubscriptionRecord) {
    if (await this.get(record.id)) {
      const check = this.renew.get(record.id);
      if (!check) throw new EventsError("forbidden", "No active subscription");
      await check();
    }
    await super.put(record);
  }
}

export interface WebhookDelivery {
  principal: string;
  send: WebhookSender;
}

export class WorldEvents extends EventsExtension {
  private readonly leases: Leases;

  constructor(delivery?: WebhookDelivery) {
    const leases = new Leases();
    super({
      // 15-second cadence targets 240 periodic reads of the principal's 300/hour (02_authority.sql).
      checkIntervalMs: 15_000,
      defaultNextPollMs: 15_000,
      ...(delivery && {
        getPrincipal: () => delivery.principal,
        webhookSender: delivery.send,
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
    definition: CheckEventDefinition<I, P>,
  ) {
    this.registerEvent(name, {
      ...definition,
      onSubscribe: (ctx, args) => {
        if (ctx.mode !== "webhook") return;
        const renew = async () => {
          await definition.check(ctx, args, null);
        };
        this.leases.renew.set(ctx.subscriptionId, renew);
        ctx.signal.addEventListener(
          "abort",
          () => {
            if (this.leases.renew.get(ctx.subscriptionId) === renew)
              this.leases.renew.delete(ctx.subscriptionId);
          },
          { once: true },
        );
      },
    });
  }
}
