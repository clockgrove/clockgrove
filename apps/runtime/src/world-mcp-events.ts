import type { BrowserScope } from "@clockgrove/contracts";
import { fromJsonSchema } from "@modelcontextprotocol/server";
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import type { JournalPage } from "./journal-inspector.js";
import { readVisitorEvents } from "./visitor-event-read.js";
import { registerVisitorEvents } from "./visitor-events.js";
import { type Subscriber, visitorWebhooks } from "./visitor-webhooks.js";
import type { WorldMcpApplication } from "./world-mcp-commands.js";
import { registerModelEvents } from "./world-mcp-event-sources.js";
import { registerGameEvents } from "./world-mcp-game-events.js";
import { readWorldMcpTool } from "./world-mcp-reads.js";
import { registerRuntimeEvents } from "./world-mcp-runtime-events.js";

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

export function worldMcpEvents(
  application: WorldMcpApplication,
  credential: string,
  ownerStream: boolean,
  subscriber?: Subscriber,
): EventsExtension {
  const webhooks = subscriber && visitorWebhooks(application, credential, subscriber);
  // 15-second cadence targets 240 periodic reads of the principal's 300/hour (02_authority.sql).
  const extension = new EventsExtension({
    checkIntervalMs: ownerStream ? 15_000 : 1000,
    defaultNextPollMs: ownerStream ? 15_000 : 1000,
    ...webhooks?.options,
  });
  registerVisitorEvents(extension, async (name, args, cursor, max) => {
    const page = await readVisitorEvents(
      (request) => application.fetch(request),
      credential,
      args,
      name,
      cursor,
      max,
    );
    webhooks?.checked(page.cursor);
    return page;
  });
  extension.registerEvent("world.journal", {
    description:
      "New world_journal entries of one exact kind in one space. Follow eventId with event_why.",
    inputSchema: journalFilter,
    payloadSchema: journalReference,
    delivery: { webhook: false },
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
        credential,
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
  registerModelEvents(extension, application, credential);
  registerRuntimeEvents(extension, application, credential);
  if (application.games) registerGameEvents(extension, application.games, credential);
  return extension;
}
