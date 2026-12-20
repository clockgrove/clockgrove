import type { EventId, ObjectId, PrincipalId, SpaceId } from "@clockgrove/contracts";
import { createWorldState, type LifecyclePolicy, type WorldState } from "@clockgrove/domain";
import {
  decideVisitorReferee,
  decideVisitorRefereeFound,
  type MobilityState,
  type RefereeTransition,
  replayVisitorReferee,
  replayVisitorRefereeStrike,
  type VisitorMap,
  type VisitorObserver,
  visitorRefereeChoices,
} from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "./partition-state.js";

interface Context {
  readonly lifecycle?: LifecyclePolicy | undefined;
  readonly policy: VisitorMap;
  readonly current: MobilityState;
  readonly visitor: VisitorObserver & {
    readonly principalId: PrincipalId;
    readonly spaceId: SpaceId | null;
  };
}

interface Pair {
  readonly toolId: ObjectId;
  readonly targetId: ObjectId;
}

/** Structural subset of the gateway record. Keep the original receipt in private evidence. */
interface Receipt {
  readonly callId: string;
  readonly alias: string;
  readonly decision: string;
  readonly attribution: {
    readonly tenantId: string;
    readonly worldId: string;
    readonly principalId?: string;
    readonly personaId?: string;
    readonly actorId: string | null;
    readonly audience?: { readonly kind: string; readonly id: string };
  };
  readonly attempts: readonly {
    readonly model: string;
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly costMicrousd: number | null;
  }[];
  readonly costMicrousd: number | null;
}

type Reply = { readonly record: Receipt } & (
  | { readonly status: "completed"; readonly value: { readonly proposal: unknown } }
  | { readonly status: "failed"; readonly code?: string; readonly rejectedProposal?: unknown }
);

/** The caller resolves visitor-facing handles before passing canonical IDs here. */
export function prepareVisitorReferee(
  { policy, current, visitor, lifecycle }: Context,
  call: { readonly alias: string; readonly callId: string; readonly action: string },
  pair?: Pair,
) {
  const { action, alias, callId } = call;
  // Keep the visitor speech bound and PostgreSQL-safe text rules.
  if (
    typeof action !== "string" ||
    !action.trim() ||
    action.length > 512 ||
    action.includes("\u0000") ||
    !action.isWellFormed()
  )
    return { ok: false, reason: "Describe your action in 1 to 512 characters." } as const;
  if (!pair) return { ok: false, reason: "Choose a tool and a target within reach." } as const;
  const { toolId, targetId } = pair;
  const eligible = visitorRefereeChoices(policy, current, visitor, pair, lifecycle);
  if (!eligible.ok) return eligible;
  const description = (id: ObjectId) => {
    const item = policy.entities.find((item) => item.id === id)!;
    return `${item.name}: ${item.description}`;
  };
  const { tenantId, worldId, timelineId, partitionId, revision } = current.state;
  return {
    ok: true,
    request: {
      alias,
      callId,
      action,
      tenantId,
      worldId,
      principalId: visitor.principalId,
      personaId: visitor.personaId,
      spaceId: eligible.spaceId,
      ...(eligible.conditions.length && {
        conditions: eligible.conditions,
        offers: eligible.offers,
      }),
      tool: description(toolId),
      target: description(targetId),
    },
    pair: { toolId, targetId },
    timelineId,
    partitionId,
    revision,
  } as const;
}

type Prepared = Extract<ReturnType<typeof prepareVisitorReferee>, { ok: true }>;

export interface RecordedRefereeEffect {
  readonly lifecycleFollows?: true;
  readonly transition: Omit<RefereeTransition, "personaId"> | null;
  readonly revision: string;
  readonly simulationTime: string;
}

export function settleVisitorReferee(
  { policy, current, visitor, lifecycle }: Context,
  prepared: Prepared,
  reply: Reply,
  eventId: EventId,
) {
  const { request, pair } = prepared;
  const { record } = reply;
  const a = record.attribution;
  if (
    record.callId !== request.callId ||
    record.alias !== request.alias ||
    a.tenantId !== request.tenantId ||
    a.worldId !== request.worldId ||
    a.principalId !== request.principalId ||
    a.personaId !== request.personaId ||
    a.actorId !== null ||
    a.audience?.kind !== "space" ||
    a.audience.id !== request.spaceId
  )
    throw new TypeError("Visitor referee receipt does not match the prepared request.");
  const { state } = current;
  if (
    state.tenantId !== request.tenantId ||
    state.worldId !== request.worldId ||
    state.timelineId !== prepared.timelineId ||
    state.partitionId !== prepared.partitionId ||
    visitor.principalId !== request.principalId ||
    visitor.personaId !== request.personaId
  )
    throw new TypeError("Visitor referee settlement context does not match the prepared request.");

  const evidence = { action: request.action, pair, receipt: record };
  const disclosure = { voiceMode: "interpreted", text: "AI referee decision" } as const;
  const unchanged = (reason: string, code?: string) =>
    ({
      state,
      evidence,
      outcome: { changed: false, reason, disclosure, ...(code && { code }) },
      effect: {
        transition: null,
        revision: state.revision.toString(),
        simulationTime: state.simulationTime.toString(),
      },
    }) as const;
  if (state.revision !== prepared.revision || visitor.spaceId !== request.spaceId)
    return unchanged("The scene changed before the action could take effect.");
  const notOffered = () => unchanged("That change was not offered to the referee.", "not-offered");
  if (reply.status === "failed") {
    const proposal = reply.rejectedProposal;
    if (reply.code === "invalid_output" && request.conditions && proposal) {
      const ruling =
        decideVisitorRefereeFound(policy, current, visitor, proposal) ??
        decideVisitorReferee(policy, current, visitor, pair, eventId, proposal, lifecycle);
      return ruling.changed ? notOffered() : unchanged(ruling.reason, ruling.code);
    }
    return unchanged("The referee could not decide this action.", reply.code);
  }

  const { proposal } = reply.value;
  const discovery = decideVisitorRefereeFound(policy, current, visitor, proposal);
  if (discovery) {
    if (!discovery.changed) return unchanged(discovery.reason, discovery.code);
    const eligible = visitorRefereeChoices(policy, current, visitor, pair, lifecycle);
    if (!eligible.ok) return unchanged(eligible.reason, eligible.code);
    if (
      !request.offers?.some(
        (offer) =>
          offer.kind === "found" &&
          proposal &&
          typeof proposal === "object" &&
          "thing" in proposal &&
          proposal.thing === offer.thing,
      )
    )
      return notOffered();
    return {
      state,
      evidence,
      discovery: discovery.fact,
      outcome: { changed: true, reason: "You discovered something.", disclosure },
      effect: {
        transition: null,
        revision: state.revision.toString(),
        simulationTime: state.simulationTime.toString(),
      },
    } as const;
  }
  const result = decideVisitorReferee(policy, current, visitor, pair, eventId, proposal, lifecycle);
  if (!result.changed) return unchanged(result.reason, result.code);
  if (
    request.offers &&
    !request.offers.some(
      (offer) =>
        proposal &&
        typeof proposal === "object" &&
        "kind" in proposal &&
        offer.kind === proposal.kind &&
        (offer.kind !== "mark" || ("grade" in proposal && proposal.grade === offer.grade)),
    )
  )
    return notOffered();
  const { personaId: _persona, ...transition } = result.transition;
  const next = createWorldState({ ...result.state, revision: state.revision + 1n });
  return {
    state: next,
    evidence,
    outcome: {
      changed: true,
      reason: transition.killed
        ? "The blow ended the inhabitant’s life."
        : transition.condition.broken
          ? "The tool broke the target."
          : "The tool left a mark on the target.",
      mark: transition.condition.mark,
      disclosure,
    },
    effect: {
      transition,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
    },
  } as const;
}

type PublicTransition = Pick<RefereeTransition, "spaceId" | "targetId" | "condition" | "killed"> & {
  readonly toolId?: never;
};

export interface VisitorRefereePayload {
  readonly effect: Omit<RecordedRefereeEffect, "transition"> & {
    readonly transition: PublicTransition | null;
  };
  readonly outcome: ReturnType<typeof settleVisitorReferee>["outcome"] & {
    readonly confirmed?: true;
  };
}

export function publicVisitorRefereePayload({
  effect: { revision, simulationTime, transition },
  outcome,
}: ReturnType<typeof settleVisitorReferee>): VisitorRefereePayload {
  return {
    outcome,
    effect: {
      revision,
      simulationTime,
      ...(transition?.killed && { lifecycleFollows: true }),
      transition: transition && {
        spaceId: transition.spaceId,
        targetId: transition.targetId,
        condition: transition.condition,
        ...(transition.killed && { killed: transition.killed }),
      },
    },
  };
}

export function replayRecordedReferee(
  state: WorldState,
  effect: RecordedRefereeEffect | VisitorRefereePayload["effect"],
): WorldState {
  const revision = effect.transition ? state.revision + 1n : state.revision;
  const simulationTime = BigInt(effect.simulationTime) as WorldState["simulationTime"];
  if (effect.revision !== revision.toString() || simulationTime < state.simulationTime)
    throw new PartitionStateIntegrityError("revision-mismatch");
  if (!effect.transition && simulationTime === state.simulationTime) return state;
  const at = { ...state, simulationTime };
  // Public journal entries carry the death in the following lifecycle event.
  const apply = effect.lifecycleFollows ? replayVisitorRefereeStrike : replayVisitorReferee;
  return createWorldState({
    ...(effect.transition ? apply(at, effect.transition) : at),
    revision,
  });
}
