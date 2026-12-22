import { decodeCanonicalNode } from "@clockgrove/contracts";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { z } from "@clockgrove/model-gateway";
import { UNCONSUMED_PAGE } from "@clockgrove/persistence";
import { EventsError } from "@modelcontextprotocol/server/ext/events";
import { operateWorldMcpTool } from "./world-mcp-operations.js";
import type { WorldMcpReadApplication } from "./world-mcp-reads.js";
import type { WorldEvents } from "./world-mcp-subscriptions.js";

const id = z.string().min(1).max(1024);
const scope = z.strictObject({ tenantId: id, worldId: id, timelineId: id, spaceId: id });
const messageId = z.string().min(1);
const payload = scope.extend({
  messageId,
  action: z.enum(["repair-publication", "replay-message", "reconcile-publication"]),
});
const reaction = z.object({
  messageId,
  status: z.enum(["pending", "leased", "failed", "delivered"]),
  attempts: z.int().nonnegative(),
  nextAttemptAt: z.int(),
  deadLetter: z.object({ at: z.int() }).nullable(),
});
const state = z.object({
  runtime: z.object({ observedAt: z.int() }),
  worldReactions: z.object({
    value: z.object({ redacted: z.boolean(), oldest: z.array(reaction).max(UNCONSUMED_PAGE) }),
  }),
});
const checkpoint = z.array(z.string().regex(/^[a-f0-9]{64}$/u)).max(UNCONSUMED_PAGE);
const sweepIntervalMs = 5 * 60_000;

function resume(cursor: string) {
  try {
    return new Set(checkpoint.parse(JSON.parse(cursor)));
  } catch {
    throw new EventsError("invalidParams", "Invalid intervention cursor");
  }
}

function intervention(
  row: z.infer<typeof reaction>,
  observedAt: number,
): z.infer<typeof payload>["action"] | null {
  if (row.status === "failed") return "repair-publication";
  if (row.status === "delivered") return row.deadLetter ? "replay-message" : null;
  return observedAt - row.nextAttemptAt >= sweepIntervalMs ? "reconcile-publication" : null;
}

/** Report newly actionable reactions visible through the caller's runtime_state inspection. */
export function registerRuntimeEvents(
  extension: WorldEvents,
  application: WorldMcpReadApplication,
  credential: () => string,
) {
  extension.registerCheck("runtime.intervention", {
    description:
      "Newly visible runtime_state interventions. Follow up with runtime_state before acting.",
    inputSchema: scope,
    payloadSchema: payload,
    async check({ maxEvents }, args, cursor) {
      const previous = cursor === null ? null : resume(cursor);
      const result = await operateWorldMcpTool(
        application,
        { name: "runtime_state", arguments: { schemaVersion: 1, ...args } },
        credential(),
      );
      if (!result.ok)
        throw new EventsError(
          result.status === 429 ? "resourceExhausted" : "forbidden",
          result.code,
        );
      const {
        runtime: { observedAt },
        worldReactions: { value },
      } = state.parse(decodeCanonicalNode(result.value));
      const current: string[] = [];
      const events = [];
      let hasMore = false;
      for (const row of value.redacted ? [] : value.oldest) {
        const action = intervention(row, observedAt);
        if (!action) continue;
        const data = { ...args, action, messageId: row.messageId };
        // A lease can settle for retry without incrementing attempts.
        const transitionAt =
          action === "reconcile-publication" ? row.nextAttemptAt : (row.deadLetter?.at ?? null);
        const eventId = sha256Hex(canonicalBytes([data, row.attempts, transitionAt]));
        if (previous && !previous.has(eventId)) {
          if (events.length === maxEvents) {
            hasMore = true;
            continue;
          }
          events.push({ eventId, timestamp: new Date(observedAt).toISOString(), data });
        }
        current.push(eventId);
      }
      return { events, hasMore, cursor: JSON.stringify(current) };
    },
  });
}
