import {
  decodeOpaqueId,
  type EventId,
  type ObjectId,
  type PrincipalId,
  type SpaceId,
} from "@clockgrove/contracts";
import {
  type AmountLoss,
  createWorldState,
  type LifecyclePolicy,
  type WorldState,
} from "@clockgrove/domain";
import {
  createDeterministicIdSource,
  decideVisitorReferee,
  decideVisitorRefereeFound,
  lookAsVisitor,
  type MobilityState,
  perceiveVisitorUse,
  type RefereeTransition,
  refereeDeath,
  replayVisitorReferee,
  replayVisitorRefereeStrike,
  requestSuccessorIntent,
  resolveVisitorTarget,
  type VisitorMap,
  type VisitorObserver,
  validSpeechText,
  visitorDark,
  visitorInventory,
  visitorItem,
  visitorItemById,
  visitorRefereeChoices,
  visitorRefereeDiscoveryChoices,
  type WorldSemanticEvent,
} from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import { WORLD_COMMAND_ID_STREAM } from "../../world-command/types.js";
import { heldBy, refused, settling, type VisitorAct, withPerceptions } from "../act.js";
import { confirmationOf, confirming } from "../confirming.js";
import type { VisitorFamily } from "../family.js";
import { joined } from "../reading.js";

export const VISITOR_REFEREE = "visitor.referee";

declare module "../family.js" {
  interface VisitorFamilies {
    attempting: {
      readonly referee: {
        readonly action: string;
        readonly toolId?: ObjectId;
        readonly targetId?: ObjectId;
      };
      readonly confirmCommandId?: string;
    };
  }
}

interface Context {
  readonly lifecycle?: LifecyclePolicy | undefined;
  readonly policy: VisitorMap;
  readonly current: MobilityState;
  readonly visitor: VisitorObserver & {
    readonly principalId: PrincipalId;
    readonly spaceId: SpaceId | null;
  };
}

export interface VisitorRefereePair {
  readonly toolId: ObjectId;
  readonly targetId: ObjectId;
}

function candidates({ policy, current, visitor }: Context) {
  const lit =
    visitor.spaceId && !visitorDark(policy, visitor.spaceId, current.state, visitor.senses);
  const held = new Set(visitorInventory(current.possessions, visitor.personaId));
  const look = lookAsVisitor(policy, visitor.spaceId, current.state, current.possessions, visitor);
  if (!look.ok) return [];
  const visible = new Set(look.entities.map(({ id }) => id));
  return current.state.entities.flatMap(({ objectId, spaceId }) => {
    if (spaceId !== visitor.spaceId) return [];
    const item = visitorItemById(policy, objectId);
    if (!item) return [];
    const view = visitorItem(policy, visitor, item, !!lit);
    // visitorItem only exposes a discoverable individual after this visitor found it.
    return view && (visible.has(view.id) || held.has(objectId) || item.discoverBy)
      ? [{ objectId, item, id: view.id, description: `${view.name}: ${view.description}` }]
      : [];
  });
}

type Effect = ReturnType<typeof visitorRefereeDiscoveryChoices>["offers"][number];
type Offer = Effect & Partial<VisitorRefereePair>;

function unpairedMenu(context: Context, hints: Partial<VisitorRefereePair>) {
  const { policy, current, visitor, lifecycle } = context;
  const { conditions, offers: discoveries } = visitorRefereeDiscoveryChoices(
    policy,
    current,
    visitor,
  );
  const offers: Offer[] = [...discoveries];
  const items = candidates(context);
  const tools = items.filter(
    ({ item, objectId }) =>
      item.toolUses?.includes("strike") && (!hints.toolId || hints.toolId === objectId),
  );
  const targets = items.filter(
    ({ item, objectId }) =>
      item.targetUses?.includes("strike") && (!hints.targetId || hints.targetId === objectId),
  );
  const objects = new Map<ObjectId, string>();
  for (const target of targets) {
    let described = false;
    for (const tool of tools) {
      const pair = { toolId: tool.objectId, targetId: target.objectId };
      const choices = visitorRefereeChoices(policy, current, visitor, pair, lifecycle);
      if (!choices.ok) continue;
      if (!described) {
        described = true;
        for (const fact of choices.conditions)
          if (fact.thing === "target") conditions.push({ ...fact, thing: target.id });
      }
      objects.set(tool.id, tool.description);
      objects.set(target.id, target.description);
      for (const effect of choices.offers)
        if (effect.kind !== "found")
          offers.push({ ...effect, toolId: tool.id, targetId: target.id });
    }
  }
  return {
    offers,
    conditions,
    objects: Array.from(objects, ([id, description]) => ({ id, description })),
  };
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
  context: Context,
  call: { readonly alias: string; readonly callId: string; readonly action: string },
  hints: Partial<VisitorRefereePair> = {},
) {
  const { action, alias, callId } = call;
  const { policy, current, visitor, lifecycle } = context;
  // Keep the visitor speech bound and PostgreSQL-safe text rules.
  if (
    typeof action !== "string" ||
    !action.trim() ||
    action.length > 512 ||
    action.includes("\u0000") ||
    !action.isWellFormed()
  )
    return { ok: false, reason: "Describe your action in 1 to 512 characters." } as const;
  if (!visitor.spaceId)
    return { ok: false, code: "not-joined", reason: "Join as a visitor first." } as const;
  const { toolId, targetId } = hints;
  const pair = toolId && targetId ? { toolId, targetId } : undefined;
  const eligible = pair && visitorRefereeChoices(policy, current, visitor, pair, lifecycle);
  if (eligible && !eligible.ok) return eligible;
  const description = (id: ObjectId) => {
    const item = visitorItemById(policy, id)!;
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
      spaceId: visitor.spaceId,
      ...(eligible && pair
        ? {
            tool: description(pair.toolId),
            target: description(pair.targetId),
            ...(eligible.conditions.length && {
              conditions: eligible.conditions,
              offers: eligible.offers,
            }),
          }
        : unpairedMenu(context, hints)),
    },
    ...(pair && { pair }),
    timelineId,
    partitionId,
    revision,
  } as const;
}

type Prepared = Extract<ReturnType<typeof prepareVisitorReferee>, { ok: true }>;

export interface RecordedRefereeEffect {
  readonly lifecycleFollows?: true;
  readonly transition:
    | (Pick<RefereeTransition, "toolId"> & Omit<PublicTransition, "toolId">)
    | null;
  readonly revision: string;
  readonly simulationTime: string;
}

export function settleVisitorReferee(
  context: Context,
  prepared: Prepared,
  reply: Reply,
  eventId: EventId,
) {
  const { policy, current, visitor, lifecycle } = context;
  const { request } = prepared;
  let { pair } = prepared;
  let publicTargetId: ObjectId | undefined;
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

  const evidence = { action: request.action, ...(pair && { pair }), receipt: record };
  const disclosure = { voiceMode: "interpreted", text: "AI decision" } as const;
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
    if (pair && reply.code === "invalid_output" && request.conditions && proposal) {
      const ruling =
        decideVisitorRefereeFound(policy, current, visitor, proposal) ??
        decideVisitorReferee(policy, current, visitor, pair, eventId, proposal, lifecycle);
      return ruling.changed ? notOffered() : unchanged(ruling.reason, ruling.code);
    }
    return unchanged("The referee could not decide this action.", reply.code);
  }

  let { proposal } = reply.value;
  const discovery = decideVisitorRefereeFound(policy, current, visitor, proposal);
  if (discovery) {
    if (!discovery.changed) return unchanged(discovery.reason, discovery.code);
    if (pair) {
      const eligible = visitorRefereeChoices(policy, current, visitor, pair, lifecycle);
      if (!eligible.ok) return unchanged(eligible.reason, eligible.code);
    }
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
  if (!pair) {
    if (!proposal || typeof proposal !== "object" || !("kind" in proposal)) return notOffered();
    if (proposal.kind === "none") return unchanged("That action has no supported effect here.");
    if (!("toolId" in proposal) || !("targetId" in proposal) || Array.isArray(proposal))
      return notOffered();
    const { toolId, targetId, ...effect } = proposal;
    const selected = request.offers?.find(
      (offer: Offer) =>
        offer.toolId === toolId &&
        offer.targetId === targetId &&
        offer.kind === effect.kind &&
        Object.keys(offer).length === Object.keys(effect).length + 2 &&
        (offer.kind !== "mark" || ("grade" in effect && effect.grade === offer.grade)),
    );
    if (!selected) return notOffered();
    const items = candidates(context);
    const tool = items.find((item) => item.id === toolId);
    const target = items.find((item) => item.id === targetId);
    if (!tool || !target) return notOffered();
    pair = { toolId: tool.objectId, targetId: target.objectId };
    publicTargetId = target.id;
    evidence.pair = pair;
    proposal = effect;
  }
  const result = decideVisitorReferee(policy, current, visitor, pair, eventId, proposal, lifecycle);
  if (!result.changed) return unchanged(result.reason, result.code);
  if (
    prepared.pair &&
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
  const { condition, lost } = transition;
  const told: { mark?: 1 | 2 | 3; lost?: AmountLoss } = lost
    ? { lost }
    : { mark: condition!.mark! };
  const next = createWorldState({ ...result.state, revision: state.revision + 1n });
  return {
    state: next,
    evidence,
    ...(publicTargetId && { publicTargetId }),
    outcome: {
      changed: true,
      reason: transition.killed
        ? "The blow ended the inhabitant’s life."
        : lost
          ? `The blow took ${lost.quantity} of them.`
          : condition?.broken
            ? "The tool broke the target."
            : "The tool left a mark on the target.",
      ...told,
      disclosure,
    },
    effect: {
      transition,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
    },
  } as const;
}

type PublicTransition = Pick<
  RefereeTransition,
  "spaceId" | "targetId" | "condition" | "lost" | "killed"
> & {
  readonly toolId?: never;
};

export interface VisitorRefereePayload {
  readonly effect: Omit<RecordedRefereeEffect, "transition"> & {
    readonly transition: PublicTransition | null;
  };
  readonly outcome: ReturnType<typeof settleVisitorReferee>["outcome"] & {
    readonly confirmed?: true;
    readonly mark?: 1 | 2 | 3;
    readonly lost?: AmountLoss;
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
        ...(transition.condition && { condition: transition.condition }),
        ...(transition.lost && { lost: transition.lost }),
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

export type PreparedReferee = Parameters<typeof settleVisitorReferee>[1];

export type RefereeAnswer =
  | {
      readonly ok: false;
      readonly code?: "referee-off" | "referee-budget" | "referee-unavailable";
      readonly reason: string;
    }
  | { readonly ok: true; readonly reply: Parameters<typeof settleVisitorReferee>[2] };

export class RefereePrepared extends Error {
  constructor(
    readonly prepared: PreparedReferee,
    readonly anchor: SpaceId,
  ) {
    super("Referee prepared");
  }
}

/** The kernel's own events of a death the referee settled, and of the successor it names. */
function refereeDeathEvents(
  { commandId, attribution, behavior }: VisitorAct,
  state: WorldState,
  objectId: ObjectId,
): WorldSemanticEvent[] {
  const { tenantId, worldId, timelineId, partitionId, simulationTime } = state;
  function scope(offset: number) {
    const eventIndex = Number(state.revision) + offset;
    if (!Number.isSafeInteger(eventIndex)) throw new RangeError("Event index exhausted");
    return {
      schemaVersion: 1 as const,
      tenantId,
      worldId,
      timelineId,
      partitionId,
      simulationTime,
      attribution,
      commandId,
      eventIndex,
      eventId: createDeterministicIdSource({
        commandId,
        eventIndex,
        randomStream: WORLD_COMMAND_ID_STREAM,
      }).next("EventId"),
      policyVersions: { routine: behavior.policy.version },
    };
  }
  const events: WorldSemanticEvent[] = [
    {
      ...scope(0),
      type: "lifecycle.died",
      payload: refereeDeath(state, objectId),
    },
  ];
  const intent = requestSuccessorIntent(state, behavior.policy, objectId);
  if ("successorId" in intent)
    events.push({
      ...scope(1),
      type: "lifecycle.successor-intended",
      payload: { objectId, successorId: intent.successorId, rule: intent.rule },
    });
  return events;
}

/** Finds what the visitor names and leaves the attempt to the referee, or says why it can't. */
function prepare(
  act: VisitorAct,
  context: Context,
  { action, toolId, targetId }: { action: string; toolId?: ObjectId; targetId?: ObjectId },
) {
  const resolve = (operand: ObjectId) =>
    resolveVisitorTarget(context.policy, context.current, act, operand);
  const tool = toolId && resolve(toolId);
  const target = targetId && resolve(targetId);
  if (target && !target.ok && target.code === "group") return refused(target);
  if (tool && !tool.ok && tool.code === "group") return refused(tool);
  if (!act.referee)
    return refused({
      code: "unavailable",
      reason: "The referee is unavailable for this action.",
    });
  if (tool && !tool.ok) return refused(tool);
  if (target && !target.ok) return refused(target);
  const prepared = prepareVisitorReferee(
    context,
    { alias: act.referee.alias, action, callId: act.eventId },
    { ...(tool && { toolId: tool.objectId }), ...(target && { targetId: target.objectId }) },
  );
  if (!prepared.ok)
    return refused({
      code: "code" in prepared ? prepared.code : "invalid-input",
      reason: prepared.reason,
    });
  throw new RefereePrepared(prepared, act.spaceId);
}

const REFEREE_FIELDS = ["schemaVersion", "action", "toolId", "targetId", "confirmCommandId"];

export const attemptingFamily: VisitorFamily<"attempting"> = {
  id: "attempting",
  commands: [VISITOR_REFEREE],
  events: [VISITOR_REFEREE],
  perceived: true,
  decode({ payload }) {
    const confirmation = confirmationOf(payload);
    const { action } = payload;
    if (
      !Object.keys(payload).every((key) => REFEREE_FIELDS.includes(key)) ||
      !validSpeechText(action)
    )
      return undefined;
    const referee = {
      action,
      ...("toolId" in payload && { toolId: decodeOpaqueId(payload.toolId, "ObjectId") }),
      ...("targetId" in payload && { targetId: decodeOpaqueId(payload.targetId, "ObjectId") }),
    };
    return joined({ referee, ...confirmation });
  },
  run(act, { referee, confirmCommandId }) {
    const { spaceId, commandId } = act;
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    const context: Context = {
      policy: act.policy,
      current: act.current,
      lifecycle: act.behavior.policy.lifecycle,
      visitor: act,
    };
    const confirmed = confirmCommandId !== undefined;
    const confirm = confirming(act, referee, confirmed);
    const decision = act.locked.refereeDecision;
    if (!confirm.matches() || (confirmed && !decision)) return confirm.mismatch();
    if (!decision) return prepare(act, context, referee);
    const { prepared, answer } = decision;
    if (!answer.ok)
      return {
        ...refused({ code: answer.code ?? "unavailable", reason: answer.reason }),
        // The journal classifies dispatch failures as unavailable even for a more specific player refusal.
        visitorDenial: "unavailable",
      };
    const settled = settleVisitorReferee(context, prepared, answer.reply, act.eventId);
    const { transition } = settled.effect;
    if (transition) {
      const warned = confirm.warning(transition.targetId, transition.condition, {
        use: "strike",
        breaking: true,
        ...(transition.killed && { killed: true }),
      });
      if (warned) return { ...warned, referee: settled.evidence };
    }
    const payload = publicVisitorRefereePayload(settled);
    const lifecycle = transition?.killed
      ? refereeDeathEvents(act, settled.state, transition.targetId)
      : [];
    const next = lifecycle.length
      ? createWorldState({
          ...settled.state,
          revision: settled.state.revision + BigInt(lifecycle.length),
        })
      : settled.state;
    // Death ends both the actor's decisions and any outstanding region dwells.
    const { schedules } = act.locked.document;
    const remaining = transition?.killed
      ? schedules.filter((item) => item.payload.objectId !== transition.targetId)
      : schedules;
    const settlement = settling(act);
    const append = {
      ...act.append(
        VISITOR_REFEREE,
        confirmed && transition
          ? { ...payload, outcome: { ...payload.outcome, confirmed: true } }
          : payload,
        {
          simulationTime: next.simulationTime,
          ...("discovery" in settled
            ? {
                settlement: {
                  ...settlement,
                  action: { kind: "referee", discovery: settled.discovery },
                },
              }
            : transition && {
                settlement: { ...settlement, action: { kind: "referee", after: next } },
              }),
          lifecycle,
          receipt: {
            ...("publicTargetId" in settled && { refereeTargetId: settled.publicTargetId }),
            ...(transition?.lost && { lost: transition.lost }),
          },
          changed: next,
          remaining,
        },
      ),
      referee: settled.evidence,
    };
    if (!transition || append.outcome === "rejected") return append;
    if (lifecycle.length && act.perception) return act.perceiveEvents(next, append);
    return withPerceptions(act, append, next, (policy, options) =>
      perceiveVisitorUse(
        next,
        {
          eventId: append.events[0]!.eventId,
          commandId,
          targetId: transition.targetId,
          spaceId,
        },
        policy,
        options,
      ),
    );
  },
  replay: {
    [VISITOR_REFEREE]: (state, payload) =>
      replayRecordedReferee(state, (payload as VisitorRefereePayload).effect),
  },
  recover({ payload, eventId, commandId, privacyClass }) {
    if (privacyClass !== "public_scene") return null;
    const { transition } = (payload as VisitorRefereePayload).effect;
    return (state, policy, options) =>
      transition
        ? perceiveVisitorUse(
            state,
            {
              commandId,
              eventId,
              targetId: transition.targetId,
              spaceId: transition.spaceId,
            },
            policy,
            options,
          )
        : undefined;
  },
};
