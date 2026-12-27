import { readWaitedActs, type WaitedAct } from "@clockgrove/persistence";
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
  "clockPolicy",
]);

/** What became of an act that waited; undefined while it waits. */
function cameOf({ settled }: WaitedAct) {
  if (settled === undefined) return undefined;
  if ("refusal" in settled) return { status: "refused" as const, ...settled.refusal };
  const { status, result } = settled.outcome;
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
        return { type, eventId, payload: outcome === undefined ? {} : { outcome } };
      }),
  };
}

export const waitingLookFamily: LookFamily<"waiting"> = {
  id: "waiting",
  // Beside others the wait is held until each of them has given their word for it.
  acts: ({ timed }) => (timed ? actsOf("sleep") : []),
  looks: [
    {
      order: 76,
      playerOnly: true,
      async show({ client, authorization, visitor, state, clockPolicy }) {
        // Where time moves with play nobody is ever still busy.
        if (clockPolicy?.time === "play") return {};
        const waited = await readWaitedActs(client, authorization, visitor);
        const busy = clockPolicy?.shared?.busy.find(
          ({ personaId }) => personaId === visitor.personaId,
        );
        let free = busy && busy.until > state.simulationTime ? busy.until : state.simulationTime;
        const acts = waited.map((one): LookedAct => {
          const { commandId, act, takes } = one;
          const settled = cameOf(one);
          if (settled) return { commandId, act, ...settled };
          const startsAt = free.toString();
          free = (free + takes) as typeof free;
          return { commandId, act, status: "waiting", startsAt };
        });
        return acts.length > 0 ? { acts } : {};
      },
    },
  ],
};
