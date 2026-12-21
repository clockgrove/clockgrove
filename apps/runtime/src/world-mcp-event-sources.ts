import { z } from "@clockgrove/model-gateway";
import { EventsError, type EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { readWorldMcpTool, type WorldMcpReadApplication } from "./world-mcp-reads.js";

const id = z.string().min(1).max(1024);
const scope = z.strictObject({ tenantId: id, worldId: id, timelineId: id, spaceId: id });
const spend = scope.extend({
  capMicrousd: z.int().positive(),
  fraction: z.number().positive().max(1),
});
const reference = scope.extend({
  callId: id,
  traceId: id,
  runId: id.nullable(),
  commandId: id.nullable(),
});
const position = z.strictObject({ recordedAtMs: z.int().nonnegative(), callId: id, traceId: id });
const page = z.object({
  calls: z.array(
    position
      .extend({
        runId: id.nullable(),
        commandId: id.nullable(),
        decision: z.string(),
        attempts: z.array(z.object({ outcome: z.string() })),
        costMicrousd: z.int().nonnegative().nullable(),
        reservedMicrousd: z.int().nonnegative(),
      })
      .strip(),
  ),
  nextCursor: z
    .strictObject({
      recordedAt: z.iso.datetime({ precision: 6 }),
      callId: id,
      invocationId: z.guid().optional(),
    })
    .nullable(),
});
type Call = z.infer<typeof page>["calls"][number];

const checkpoint = z.strictObject({
  after: position.nullable(),
  pending: z
    .strictObject({ head: position, before: page.shape.nextCursor.unwrap(), tail: position })
    .optional(),
  includeAfter: z.literal(true).optional(),
  spent: z.int().nonnegative(),
});
type Checkpoint = z.infer<typeof checkpoint>;

function resume(cursor: string): Checkpoint {
  try {
    return checkpoint.parse(JSON.parse(cursor));
  } catch {
    throw new EventsError("invalidParams", "Invalid model cursor");
  }
}

function mark({ recordedAtMs, callId, traceId }: Call) {
  return { recordedAtMs, callId, traceId };
}

function failed(call: Call) {
  return (
    !["primary", "fallback", "completed"].includes(call.decision) ||
    call.attempts.some(
      ({ outcome }) => outcome !== "completed" && outcome !== "skipped_breaker_open",
    )
  );
}

export function registerModelEvents(
  extension: EventsExtension,
  application: WorldMcpReadApplication,
  credential: string,
) {
  async function check(args: z.infer<typeof scope>, cursor: string | null, threshold?: number) {
    const state = cursor === null ? null : resume(cursor);
    const result = await readWorldMcpTool(
      application,
      {
        name: "model_call_search",
        arguments: {
          version: 1,
          ...args,
          ...(state === null ? { limit: 1 } : { cursor: state.pending?.before }),
        },
      },
      credential,
    );
    if (!result.ok)
      throw new EventsError(result.status === 429 ? "resourceExhausted" : "forbidden", result.code);
    const { calls, nextCursor } = page.parse(result.value);
    const head = state?.pending?.head ?? (calls[0] && mark(calls[0]));
    if (!state) return { events: [], cursor: JSON.stringify({ after: head ?? null, spent: 0 }) };
    if (!head || state.spent === threshold) return { events: [], cursor };
    const { after } = state;
    const index = calls.findIndex(
      (call) =>
        after &&
        call.callId === after.callId &&
        call.traceId === after.traceId &&
        call.recordedAtMs === after.recordedAtMs,
    );
    const end = index < 0 ? undefined : index + (state.includeAfter ? 1 : 0);
    const fresh = calls
      .slice(0, end)
      .filter((call) => !after || call.recordedAtMs >= after.recordedAtMs)
      .reverse();
    const oldest = fresh[0];
    const more = index < 0 && nextCursor && oldest && fresh.length === calls.length;
    const next: Checkpoint = more
      ? { ...state, pending: { head, before: nextCursor, tail: mark(oldest) } }
      : { after: fresh.length || state.pending ? head : after, spent: state.spent };
    let matches: Call[] = [];
    if (threshold === undefined) {
      matches = fresh.filter(failed);
    } else if (!more) {
      // Search runs newest first. Settle only the oldest unseen page, then
      // resume from its newest call so the crossing identifies the right charge.
      const newest = fresh.at(-1);
      next.after = newest ? mark(newest) : after;
      // A page boundary can fall exactly on the previous watermark. Re-read
      // the adjacent charge through the tool, never from the client cursor.
      if (!newest && state.pending) {
        next.after = state.pending.tail;
        next.includeAfter = true;
      }
      for (const call of fresh) {
        next.spent = Math.min(threshold, next.spent + (call.costMicrousd ?? call.reservedMicrousd));
        if (next.spent === threshold) {
          matches.push(call);
          break;
        }
      }
    }
    return {
      events: matches.map(({ callId, traceId, runId, commandId, recordedAtMs }) => ({
        eventId: callId,
        timestamp: new Date(recordedAtMs).toISOString(),
        data: { ...args, callId, traceId, runId, commandId },
      })),
      cursor: JSON.stringify(next),
    };
  }
  extension.registerEvent("model.failed", {
    description: "Failed or refused model calls, including failed attempts recovered by fallback.",
    inputSchema: scope,
    payloadSchema: reference,
    delivery: { poll: false, webhook: false },
    check: (_ctx, args, cursor) => check(args, cursor),
  });
  extension.registerEvent("spend.crossed", {
    description:
      "Visible model spend reaches the requested fraction of capMicrousd since subscription.",
    inputSchema: spend,
    payloadSchema: reference,
    delivery: { poll: false, webhook: false },
    check: (_ctx, { capMicrousd, fraction, ...args }, cursor) =>
      check(args, cursor, Math.ceil(capMicrousd * fraction)),
  });
}
