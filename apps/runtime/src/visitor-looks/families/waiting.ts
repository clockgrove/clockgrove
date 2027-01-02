import { visitorKey } from "@clockgrove/domain";
import { guestScenePosition, readWaitedActs, type WaitedAct } from "@clockgrove/persistence";
import { decodeCanonicalBytes } from "@clockgrove/simulator";
import { guestCommands } from "../../guest-tools/listed-families.js";
import { performedFromReceipt } from "../../guest-tools/outcomes.js";
import { message } from "../../guest-tools/schema.js";
import { VISITOR_DENIED } from "../../visitors.js";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    waiting: true;
  }
  interface LookFields {
    /**
     * The looker's acts that wait for an earlier one to end, and what came of those that waited, in
     * the order given; none, no field.
     */
    readonly acts: readonly LookedAct[];
  }
}

type LookedAct = { readonly commandId: string; readonly act: string } & (
  | { readonly status: "waiting" /** In simulation ms. */; readonly startsAt: string }
  | {
      readonly status: "committed";
      readonly performed?: NonNullable<ReturnType<typeof performedFromReceipt>>;
      /** What its receipt told. */
      readonly value: Readonly<Record<string, unknown>>;
      readonly events: readonly {
        readonly type: string;
        readonly eventId: string;
        readonly payload: { readonly outcome?: unknown };
      }[];
    }
  | { readonly status: "refused"; readonly code: string; readonly reason: string | null }
);

/** What of a receipt's value is for the journal, not for the player. */
const JOURNALED = new Set([
  "status",
  "revision",
  "complete",
  "eventCount",
  "stateHash",
  "refereeTargetId",
  "refereeToolId",
  "clockPolicy",
]);

/** What became of an act that waited; undefined while it waits. */
function cameOf({ settled }: WaitedAct) {
  if (settled === undefined) return undefined;
  if ("refusal" in settled) return { status: "refused" as const, ...settled.refusal };
  return waitedResult(settled.outcome.status, settled.outcome.result);
}

export function waitedResult(
  status: string,
  result: {
    value: Readonly<Record<string, unknown>>;
    events: readonly { type: string; eventId: string; payload: unknown }[];
  },
) {
  const { value } = result;
  if (status === "rejected") {
    const { code, reason } = (value.refusal ?? {}) as { code?: string; reason?: string };
    return {
      status: "refused" as const,
      code: code ?? String(value.reasonCode),
      reason: code === undefined ? VISITOR_DENIED : (reason ?? null),
    };
  }
  return {
    status: "committed" as const,
    value: Object.fromEntries(Object.entries(value).filter(([key]) => !JOURNALED.has(key))),
    events: result.events
      .filter(({ type }) => type === "visitor.referee" || type === "visitor.media")
      .map(({ type, eventId, payload }) => {
        const { outcome } = payload as { outcome?: unknown };
        const { refereeTargetId, refereeToolId } = value;
        if (type === "visitor.referee" && refereeTargetId && refereeToolId)
          return {
            type,
            eventId,
            payload: {
              outcome: { ...message(outcome), targetId: refereeTargetId, toolId: refereeToolId },
            },
          };
        return { type, eventId, payload: outcome === undefined ? {} : { outcome } };
      }),
  };
}

/** Only the effect leaves the server. A command can contain private words and attribution. */
function newlyPerformed(one: WaitedAct, partitionId: string, after: bigint, head: bigint) {
  if (!one.commandBytes || !one.settled || !("outcome" in one.settled)) return;
  const { events, value } = one.settled.outcome.result;
  const event = events[0];
  if (
    !event ||
    event.partitionId !== partitionId ||
    event.partitionSequence <= after ||
    event.partitionSequence > head
  )
    return;
  const decoded = decodeCanonicalBytes(one.commandBytes);
  if (!decoded.ok) return;
  const command = message(message(decoded.value)?.command);
  if (typeof command?.type !== "string") return;
  return performedFromReceipt(
    guestCommands.get(command.type),
    { payload: message(command.payload), listener: undefined },
    value,
  );
}

export const waitingLookFamily: LookFamily<"waiting"> = {
  id: "waiting",
  // Beside others the wait is held until each of them has given their word for it.
  acts: ({ timed }) => (timed ? actsOf("sleep") : []),
  looks: [
    {
      order: 76,
      playerOnly: true,
      async show({
        requests,
        client,
        authorization,
        visitor,
        state,
        clockPolicy,
        head,
        view,
        waits,
      }) {
        // Where time moves with play nobody is ever still busy.
        if (clockPolicy?.time === "play") {
          const player = visitorKey({ ...visitor, principalId: authorization.principalId });
          const commandId = clockPolicy.reports?.find((r) => r.player === player)?.requestId;
          if (!commandId || !waits) return {};
          const value = await waits.waited(visitor, commandId, requests);
          return value
            ? { acts: [{ commandId, value, act: "wait", status: "committed", events: [] }] }
            : {};
        }
        const waited =
          requests?.waited ??
          (await readWaitedActs(client, authorization, visitor, waits?.reader.playerKeys));
        const position = waited.some((one) => one.commandBytes)
          ? (requests?.position ?? (await guestScenePosition(client, authorization, visitor)))
          : undefined;
        const after = [position?.looked, position?.consumed].reduce<bigint>(
          (latest, at) => (at && at > latest ? at : latest),
          0n,
        );
        const busy = clockPolicy?.shared?.busy.find(
          ({ personaId }) => personaId === visitor.personaId,
        );
        let free = busy && busy.until > state.simulationTime ? busy.until : state.simulationTime;
        const acts = waited.map((one): LookedAct => {
          const { commandId, act, takes } = one;
          const settled = cameOf(one);
          if (settled) {
            const performed =
              settled.status === "committed" && settled.value.visitorSpaceId === view.spaceId
                ? newlyPerformed(one, visitor.partitionId, after, head)
                : undefined;
            return { commandId, act, ...settled, ...(performed && { performed }) };
          }
          const startsAt = free.toString();
          free = (free + takes) as typeof free;
          return { commandId, act, status: "waiting", startsAt };
        });
        return acts.length > 0 ? { acts } : {};
      },
    },
  ],
};
