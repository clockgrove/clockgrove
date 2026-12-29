import type {
  VisitorBody,
  VisitorIdentity,
  WorldBehaviorPack,
  WorldEntity,
} from "@clockgrove/domain";
import { findEntity } from "@clockgrove/domain";
import {
  actingHolder,
  bodyKind,
  FACT_SENSES,
  sensesOf,
  visitorFact,
  visitorsOf,
} from "@clockgrove/kernel";
import type { JournalEventDraft, JournalExecuteRequest } from "../journal.js";
import { scheduleChanges } from "../partition-state.js";
import type { ActPerception, VisitorAct } from "../visitor/act.js";
import { characterHands } from "../visitor/bodies.js";
import type { InstalledVisitorPolicy } from "../visitor/family.js";
import { familiesOf } from "../visitor/registered.js";
import type { AdmittedVisitorAct } from "../visitor-command.js";
import type { SettlingRound } from "./game-turns.js";
import { worldReactionDispatches } from "./record.js";
import type { LockedPartitionState, WorldCommandAppend } from "./types.js";
import { runVisit } from "./visit.js";

type Document = LockedPartitionState["document"];

/** What a command brings to the acts it does for players who did not send it. */
export interface Acting {
  readonly request: JournalExecuteRequest;
  readonly locked: LockedPartitionState;
  readonly behavior: WorldBehaviorPack;
  readonly installed: InstalledVisitorPolicy;
  /** What the world declares of perception: such an act is perceived as one by hand is. */
  readonly perception: ActPerception | undefined;
  readonly wallTime: (() => bigint) | undefined;
}

/** The command's request with `body` as whoever does what `cause` made them do. */
export function attributedTo(
  request: JournalExecuteRequest,
  { principalId, worldMembershipId, personaId }: VisitorIdentity,
  cause: string,
) {
  const attribution = {
    principalId,
    worldMembershipId,
    personaId,
    effectiveActorId: personaId,
    immediateCauseId: cause,
    causalRootActionId: request.command.attribution.causalRootActionId,
  };
  return { ...request, command: { ...request.command, attribution } };
}

/** The family that answers a visitor's act and what it decides, or `undefined` when none takes it. */
export function admittedOrder(
  { type, payload }: { readonly type: string; readonly payload: Readonly<Record<string, unknown>> },
  installed: InstalledVisitorPolicy,
  personaId: VisitorBody["personaId"],
): AdmittedVisitorAct | undefined {
  for (const family of familiesOf(type)) {
    const decide = family.decode({ type, payload, installed, personaId });
    if (!decide) continue;
    const inner = family.carries?.({ payload });
    if (!inner) return { family, decide };
    const carried = admittedOrder(inner, installed, personaId);
    if (carried) return { family, decide, carried: { ...carried, command: inner } };
    return undefined;
  }
  return undefined;
}

const bodyChannels = [...FACT_SENSES, "taste"] as const;

export function residentRules(
  installed: InstalledVisitorPolicy,
  actor: WorldEntity,
): InstalledVisitorPolicy {
  const senses = visitorFact(
    { ...installed.policy, ...(installed.facts && { facts: installed.facts }) },
    bodyKind(actor),
    "senses",
  );
  const bodySenses = Array.isArray(senses)
    ? bodyChannels.filter((sense) => senses.includes(sense))
    : bodyChannels;
  return { ...installed, policy: { ...installed.policy, bodySenses } };
}

/**
 * One player's own act, judged and recorded within somebody else's command on the state `after`. The
 * live membership's `roles` are the acting ones, never those of the command's sender.
 */
export function actFor(
  { request, locked, behavior, installed, perception, wallTime }: Acting,
  after: Document,
  offset: number,
  {
    body,
    roles,
    act: { type, payload },
    cause,
    settling,
    inspect,
  }: {
    readonly body: VisitorIdentity & { readonly spaceId: NonNullable<VisitorBody["spaceId"]> };
    readonly roles: readonly string[];
    readonly act: {
      readonly type: string;
      readonly payload: Readonly<Record<string, unknown>>;
    };
    readonly cause: string;
    readonly settling?: SettlingRound;
    readonly inspect?: (act: VisitorAct) => void;
  },
): WorldCommandAppend {
  const attributed = attributedTo(request, body, cause);
  const person = actingHolder(body);
  const actor = person.kind === "character" && findEntity(after.state.entities, person.objectId);
  const rules = actor ? residentRules(installed, actor) : installed;
  const admitted = admittedOrder({ type, payload }, rules, body.personaId);
  if (!admitted) throw new TypeError(`no visitor act ${type} to do for a player`);
  const visitors = visitorsOf(after.state);

  const possessions = visitors.held();
  // Adapt only the hand projection. The entity and the journal retain character holders.
  const hands =
    person.kind === "character"
      ? characterHands(after.state, possessions, person.objectId).possessions
      : possessions;
  const listeners = (locked.visitorListeners ?? []).flatMap((v) => {
    const here = visitors.body(v)?.spaceId;
    return here ? [{ ...v, spaceId: here }] : [];
  });
  // The addressee may have moved since submission or during an earlier step.
  const to = type === "visitor.whisper" ? payload.recipient : undefined;
  const local =
    to && typeof to === "object" && "personaId" in to
      ? listeners.filter((one) => one.personaId === to.personaId && one.spaceId === body.spaceId)
      : [];
  const recipient = local.length === 1 ? local[0] : undefined;
  // Only a character can confirm here. A player's standing instruction never
  // inherits either the initiating player's receipt or the character's consent.
  const { warningActHash: _previous, ...snapshot } = locked;
  const visit = (
    admitted: AdmittedVisitorAct,
    payload: Readonly<Record<string, unknown>>,
    warningActHash?: string,
  ) =>
    runVisit(
      { admitted, installed: rules, ...(wallTime && { wallTime }), referee: undefined },
      {
        ...attributed,
        command: {
          ...attributed.command,
          type,
          payload,
          expected: { partitionRevision: after.state.revision },
        },
      },
      {
        ...(actor ? snapshot : locked),
        ...(warningActHash && { warningActHash }),
        document: after,
        visitorAnchor: body.spaceId,
        visitorListeners: listeners,
        holdings: {
          possessions: hands,
          presentPersonas: actor
            ? listeners
                .filter((one) => one.spaceId === body.spaceId && one.personaId !== body.personaId)
                .map((one) => one.personaId)
            : [],
          ...(recipient && {
            presentRecipient: {
              recipientPersonaId: recipient.personaId,
              recipientPrincipalId: recipient.principalId,
              recipientWorldMembershipId: recipient.worldMembershipId,
            },
          }),
        },
      },
      {
        ...attributed.command.attribution,
        authorityDecisionId: request.authorityDecision.authorityDecisionId,
      },
      behavior,
      after.state,
      sensesOf(visitors, body),
      perception,
      locked.sharedWorld === true || visitors.shared(),
      { visitor: body, offset, roles, ...(inspect && { inspect }), ...(settling && { settling }) },
    );
  const result = visit(admitted, payload);
  if (!actor || result.outcome !== "rejected" || "confirmCommandId" in payload) return result;
  const warning = (result.stableResult as { refusal?: { code?: string; actHash?: string } } | null)
    ?.refusal;
  if (warning?.code !== "confirmation-required" || !warning.actHash) return result;
  const confirmed = { ...payload, confirmCommandId: attributed.command.commandId };
  const retry = admittedOrder({ type, payload: confirmed }, rules, body.personaId);
  return retry ? visit(retry, confirmed, warning.actHash) : result;
}

/** `step` with the players' acts it brought about, whose `events` and state follow its own. */
export function withActs(
  { request, locked, perception }: Pick<Acting, "request" | "locked" | "perception">,
  step: WorldCommandAppend,
  acts: readonly WorldCommandAppend[],
  {
    after,
    state,
    events,
    privateResponses,
  }: {
    readonly after: Document;
    readonly state: NonNullable<WorldCommandAppend["state"]>;
    readonly events: readonly JournalEventDraft[];
    readonly privateResponses: readonly string[];
  },
): WorldCommandAppend {
  const startingThings = new Map(
    // A thing stands as it did before the first of the command's acts to touch it.
    [step, ...acts].reverse().flatMap((act) => [...(act.startingThings ?? [])]),
  );
  return {
    ...step,
    after,
    state,
    events,
    gameEvidence: [step, ...acts].flatMap((one) => one.gameEvidence ?? []),
    responseTries: [
      ...(step.responseTries ?? []),
      ...acts.flatMap(({ tried, events, responseTries }) => [
        // Resident play can already have handed its own claim to the step.
        ...(tried && tried !== step.tried && events[0]
          ? [{ fact: tried.fact, cause: events[0].eventId }]
          : []),
        ...(responseTries ?? []),
      ]),
    ],
    gameMoves: [step, ...acts].flatMap((one) => one.gameMoves ?? []),
    privateResponses,
    // A command has one dispatch, whichever of its acts the world reacts to, and it counts them all.
    ...([step, ...acts].some((act) => act.dispatches?.length) && {
      dispatches: worldReactionDispatches(request, events),
    }),
    ...(startingThings.size > 0 && { startingThings }),
    schedules: scheduleChanges(locked.schedules, state.schedules),
    // The step's own perceptions end before these acts, so the pass reads them all from the journal.
    ...(perception && acts.some((act) => act.perceptions) && { perceptions: perception }),
    stableResult: {
      ...(step.stableResult as object),
      stateHash: state.stateHash,
      revision: state.revision.toString(),
    },
    ...(state.revision !== step.state?.revision && {
      projectionDelta: {
        fromRevision: locked.revision.toString(),
        ...(step.projectionDelta as object),
        toRevision: state.revision.toString(),
      },
    }),
  };
}
