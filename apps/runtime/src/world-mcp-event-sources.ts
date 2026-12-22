import { z } from "@clockgrove/model-gateway";
import { EventsError, type EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { deliveryPosition } from "./model-calls.js";
import { readWorldMcpTool, type WorldMcpReadApplication } from "./world-mcp-reads.js";

const id = z.string().min(1).max(1024);
const scope = z.strictObject({ tenantId: id, worldId: id, timelineId: id, spaceId: id });
const spend = scope.extend({
  capMicrousd: z.int().positive(),
  fraction: z.number().positive().max(1),
});
const identity = {
  callId: id,
  traceId: id,
  runId: id.nullable(),
  commandId: id.nullable(),
};
const reference = scope.extend(identity);
const call = z.object({
  ...identity,
  recordedAtMs: z.int().nonnegative(),
  deliveryPosition,
  decision: z.string(),
  attempts: z.array(z.object({ outcome: z.string() })),
  costMicrousd: z.int().nonnegative().nullable(),
  reservedMicrousd: z.int().nonnegative(),
});
type Call = z.infer<typeof call>;

const checkpoint = z.strictObject({
  after: deliveryPosition,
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

// Use the decimal fraction supplied to the tool. Floating-point multiplication
// can turn an exact 55 microdollars into 55.00000000000001 before rounding up.
function spendThreshold(cap: number, fraction: number) {
  const [mantissa = "", exponent = "0"] = String(fraction).split("e");
  const [whole = "", decimals = ""] = mantissa.split(".");
  const scale = 10n ** BigInt(decimals.length - Number(exponent));
  return Number((BigInt(cap) * BigInt(whole + decimals) + scale - 1n) / scale);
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
  async function check(
    args: z.infer<typeof scope>,
    cursor: string | null,
    maxEvents?: number,
    threshold?: number,
  ) {
    const state = cursor === null ? null : resume(cursor);
    const result = await readWorldMcpTool(
      application,
      {
        name: "model_call_search",
        arguments: {
          version: 1,
          ...args,
          eventAfter: state?.after ?? "head",
        },
      },
      credential,
    );
    if (!result.ok)
      throw new EventsError(result.status === 429 ? "resourceExhausted" : "forbidden", result.code);
    const { calls } = z.object({ calls: z.array(call) }).parse(result.value);
    if (!state)
      return {
        events: [],
        cursor: JSON.stringify({ after: calls[0]?.deliveryPosition ?? "0", spent: 0 }),
      };
    const matches: Call[] = [];
    let hasMore = false;
    for (const item of calls) {
      if (threshold === undefined && matches.length === maxEvents && failed(item)) {
        hasMore = true;
        break;
      }
      state.after = item.deliveryPosition;
      if (threshold === undefined) {
        if (failed(item)) matches.push(item);
      } else if (state.spent < threshold) {
        state.spent = Math.min(
          threshold,
          state.spent + (item.costMicrousd ?? item.reservedMicrousd),
        );
        if (state.spent === threshold) matches.push(item);
      }
    }
    return {
      hasMore,
      events: matches.map(
        ({ callId, traceId, runId, commandId, recordedAtMs, deliveryPosition }) => ({
          eventId: `${threshold === undefined ? "model.failed" : "spend.crossed"}:${deliveryPosition}`,
          timestamp: new Date(recordedAtMs).toISOString(),
          data: { ...args, callId, traceId, runId, commandId },
        }),
      ),
      cursor: JSON.stringify(state),
    };
  }
  extension.registerEvent("model.failed", {
    description: "Failed or refused model calls, including failed attempts recovered by fallback.",
    inputSchema: scope,
    payloadSchema: reference,
    delivery: { webhook: false },
    check: ({ maxEvents }, args, cursor) => check(args, cursor, maxEvents),
  });
  extension.registerEvent("spend.crossed", {
    description:
      "Visible model spend reaches the requested fraction of capMicrousd since subscription.",
    inputSchema: spend,
    payloadSchema: reference,
    delivery: { webhook: false },
    check: ({ maxEvents }, { capMicrousd, fraction, ...args }, cursor) =>
      check(args, cursor, maxEvents, spendThreshold(capMicrousd, fraction)),
  });
}
