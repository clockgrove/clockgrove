import type { BrowserScope } from "@clockgrove/contracts";
import { fromJsonSchema } from "@modelcontextprotocol/server";
import {
  type CheckEventDefinition,
  EventsError,
  EventsExtension,
} from "@modelcontextprotocol/server/ext/events";
import type { JournalPage } from "./journal-inspector.js";
import { registerOwnerEvents } from "./owner-events.js";
import { readVisitorEvents } from "./visitor-event-read.js";
import { registerVisitorEvents } from "./visitor-events.js";
import { newsWebhooks, registerNewsEvent } from "./visitor-news.js";
import { type Subscriber, visitorWebhooks } from "./visitor-webhooks.js";
import type { WorldMcpApplication } from "./world-mcp-commands.js";
import { registerModelEvents } from "./world-mcp-event-sources.js";
import { registerReportEvent } from "./world-mcp-moderation.js";
import { readWorldMcpTool } from "./world-mcp-reads.js";
import { registerRuntimeEvents } from "./world-mcp-runtime-events.js";
import type { EventsCall } from "./world-mcp-server.js";
import { type WebhookDelivery, WorldEvents } from "./world-mcp-subscriptions.js";
import { NEWS_EVENT } from "./world-news-kinds.js";

function fields<T>(...keys: (keyof T & string)[]) {
  return fromJsonSchema<T>({
    type: "object",
    properties: Object.fromEntries(
      keys.map((key) => [key, { type: "string" as const, minLength: 1 }]),
    ),
    required: keys,
    additionalProperties: false,
  });
}

// PostgreSqlObjectHistoryReader.read scans 100 partition positions, including hidden rows.
const journalWindow = 100n;
const scopeFields = ["tenantId", "worldId", "timelineId", "spaceId"] as const;
const journalFilter = fields<BrowserScope & { kind: string }>(...scopeFields, "kind");
const journalReference = fields<BrowserScope & { eventId: string; commandId: string }>(
  ...scopeFields,
  "eventId",
  "commandId",
);

// The SDK enables webhooks for the whole catalog. When only visitor webhooks are
// configured, exclude every owner check from that delivery mode.
type Schema = ReturnType<typeof fromJsonSchema>;
class VisitorWebhookCatalog extends WorldEvents {
  override registerCheck<I extends Schema, P extends Schema>(
    name: string,
    definition: CheckEventDefinition<I, P>,
  ) {
    super.registerCheck(name, {
      ...definition,
      delivery: { ...definition.delivery, webhook: false },
    });
  }
}

function registerVisitors(
  extension: EventsExtension,
  application: WorldMcpApplication,
  credential: string,
  checked?: (cursor: string) => void,
) {
  registerVisitorEvents(extension, async (name, args, cursor, max) => {
    const page = await readVisitorEvents(
      (request) => application.fetch(request),
      credential,
      args,
      name,
      cursor,
      max,
    );
    checked?.(page.cursor);
    return page;
  });
}

export function worldMcpEvents(
  application: WorldMcpApplication,
  credential: string | (() => string),
  delivery?: WebhookDelivery,
  subscriber?: Subscriber,
  call?: EventsCall,
): EventsExtension {
  const newsInput = fields<Record<string, unknown>>(...scopeFields);
  if (call?.name === NEWS_EVENT && typeof credential === "string" && subscriber) {
    const extension = new EventsExtension(
      newsWebhooks({
        method: call.method,
        runtime: (request) => application.fetch(request),
        visitor: async () => ({ token: credential, scope: Object(call.arguments) }),
        principal: subscriber.principalId,
        sending: subscriber,
        keys: application.newsKeys,
      }),
    );
    registerNewsEvent(extension, newsInput);
    return extension;
  }
  const visitorEvent = typeof call?.name === "string" && call.name.startsWith("visitor.");
  if (visitorEvent && typeof credential === "string") {
    const webhooks = subscriber && visitorWebhooks(application, credential, subscriber);
    const extension = new EventsExtension({
      checkIntervalMs: 1000,
      defaultNextPollMs: 1000,
      ...webhooks?.options,
    });
    registerVisitors(extension, application, credential, webhooks?.checked);
    return extension;
  }
  const extension =
    !delivery && subscriber
      ? new VisitorWebhookCatalog({
          principal: subscriber.principalId,
          send: async () => ({ error: "connection_refused" }),
        })
      : new WorldEvents(delivery);
  if (typeof credential === "string") {
    registerVisitors(extension, application, credential);
    if (subscriber) registerNewsEvent(extension, newsInput);
  }
  const bearer = typeof credential === "string" ? () => credential : credential;
  extension.registerCheck("world.journal", {
    description:
      "New world_journal entries of one exact kind in one space. Follow eventId with event_why.",
    inputSchema: journalFilter,
    payloadSchema: journalReference,
    // The SDK awaits the first check before acknowledging a new or resumed stream.
    async check({ maxEvents }, { kind, ...scope }, cursor) {
      if (cursor !== null && !/^(0|[1-9][0-9]{0,18})$/u.test(cursor))
        throw new EventsError("invalidParams", "Invalid journal cursor");
      const after = cursor === null ? null : BigInt(cursor);
      const end = after === null ? null : after + journalWindow;
      const result = await readWorldMcpTool(
        application,
        {
          name: "world_journal",
          arguments: {
            schemaVersion: 1,
            ...scope,
            // The inspector clamps this exclusive bound to head + 1.
            ...(end === null || end + 1n >= 10n ** 19n ? {} : { beforeSequence: String(end + 1n) }),
          },
        },
        bearer(),
      );
      if (!result.ok)
        throw new EventsError(
          result.status === 429 ? "resourceExhausted" : "forbidden",
          result.code,
        );
      const page = result.value as JournalPage;
      const head = BigInt(page.journalHead);
      if (after === null) return { events: [], cursor: page.journalHead };
      if (after > head) throw new EventsError("invalidParams", "Invalid journal cursor");
      const matches = page.events
        .filter((event) => event.type === kind && BigInt(event.partitionSequence) > after)
        .reverse();
      const pageMatches = matches.slice(0, maxEvents);
      const hasMore = pageMatches.length < matches.length;
      const events = pageMatches.map(({ eventId, commandId, recordedAt }) => ({
        eventId,
        timestamp: recordedAt,
        data: { ...scope, eventId, commandId },
      }));
      return {
        events,
        hasMore,
        cursor: hasMore
          ? pageMatches.at(-1)!.partitionSequence
          : end !== null && end < head
            ? String(end)
            : page.journalHead,
      };
    },
  });
  registerModelEvents(extension, application, bearer);
  registerOwnerEvents(extension, application, bearer);
  registerReportEvent(extension, application, bearer);
  registerRuntimeEvents(extension, application, bearer);
  return extension;
}
