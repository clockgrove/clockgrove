import type {
  AttributionEnvelope,
  CommandId,
  EventId,
  ObjectId,
  PrincipalId,
  SpaceId,
  WorldMembershipId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import type { VisitorIdentity, WorldBehaviorPack, WorldState } from "@clockgrove/domain";
import {
  attendingCalls,
  cognitionTime,
  commonsVisitorMap,
  DEFAULT_RELATIONSHIP_POLICY,
  type MobilityState,
  type PerceivedCognition,
  playerMap,
  type VisitorMap,
  type VisitorSenses,
  type WorldPerceptionPolicy,
} from "@clockgrove/kernel";
import type { JournalExecuteRequest } from "../journal.js";
import type { ControlRecord } from "../world-command/record.js";
import type {
  LockedPartitionState,
  WorldCommandAppend,
  WorldCommandPorts,
} from "../world-command/types.js";
import type { WorldCommandPerceptions } from "../world-perception.js";
import type { InstalledVisitorPolicy, JudgedAct } from "./family.js";
import type { VisitorOffer, VisitorScene } from "./offers.js";

/** What a committed act's perceptions are worked out with, when the world declares perception. */
export type ActPerception = Omit<WorldCommandPerceptions, "perceptions" | "end">;

declare const projected: unique symbol;
type ActMap = VisitorMap & {
  readonly spaces: VisitorMap["spaces"] & { readonly [projected]: true };
};

export function actMap<P extends VisitorMap>(
  policy: P,
  state: WorldState,
  by: VisitorIdentity,
  spaceId: SpaceId,
): P & ActMap {
  return commonsVisitorMap(
    playerMap(policy, state, by),
    state.commons,
    by.personaId,
    state.simulationTime,
    spaceId,
  ) as P & ActMap;
}

/**
 * One admitted act on the locked state: who acts, where, on what, and the ways to answer. `run` of
 * every family is passed one, so a family file imports nothing that builds it.
 */
export interface VisitorAct {
  readonly putOutside: typeof import("../world-command/acting.js").putOutside;
  readonly request: JournalExecuteRequest;
  readonly locked: LockedPartitionState;
  readonly behavior: WorldBehaviorPack;
  readonly installed: InstalledVisitorPolicy & { readonly policy: ActMap };
  readonly policy: ActMap;
  readonly state: WorldState;
  readonly current: MobilityState;
  readonly senses: VisitorSenses;
  readonly spaceId: SpaceId;
  /** Current locked roles when acting on a standing instruction during someone else's command. */
  readonly standingRoles?: readonly string[];
  readonly principalId: PrincipalId;
  readonly personaId: WorldPersonaId;
  readonly worldMembershipId: WorldMembershipId;
  readonly commandId: CommandId;
  /** The journal attribution of the act's events, sealed with its own decision. */
  readonly attribution: AttributionEnvelope;
  /** The id of the act's first event. */
  readonly eventId: EventId;
  /** The id of the act's event at `index`, in the order the act is recorded. */
  eventAt(index: number): EventId;
  readonly accountEvidence?: WorldCommandPorts["accountEvidence"];
  readonly referee: WorldCommandPorts["referee"];
  readonly perception: ActPerception | undefined;
  /** The acts every family offers in a scene. */
  offers(scene: VisitorScene): readonly VisitorOffer[];
  /** Commits the act: its own event, and what `record` says went with it. */
  append(type: string, payload: object | null, record?: ControlRecord): WorldCommandAppend;
  /** The ordinary act this one carries: `judge` says what it would do or its refusal, `run` does it. */
  readonly carried?: {
    judge(): JudgedAct | { readonly refused: WorldCommandAppend };
    run(): WorldCommandAppend;
  };
  /** What residents perceived of world events the act caused, such as a death. */
  perceiveEvents(append: WorldCommandAppend): WorldCommandAppend;
}

/**
 * What an allowed act was answered: a character's or an animal's own no, how things are with them, or
 * that an undo took back what it answers. The command is refused, and the visitor's authority decision
 * stays an `allow`.
 */
const ANSWERS: ReadonlySet<string> = new Set([
  "fastened",
  "not-fastened",
  "fastening-unchanged",
  "broken",
  "apart",
  "declined",
  "will-not-climb",
  "not-led",
  "already-led",
  "no-matter",
  "sealed",
  "not-empty",
  "ecology-bound",
  "missing-piece",
  "too-many-uses",
  "not-damaged",
  "wrong-material",
  "no-tool",
  "no-know-how",
  "no-wound",
  "already-bound",
  "no-exit",
  "unknown-space",
  "same-space",
  "too-many-orders",
  "no-word",
  "taken-back",
]);

/** An act that changed nothing, with the visitor's own reason. */
export function refused({
  code,
  reason,
  ruleId,
  binding,
  playerReason,
}: {
  readonly code: string;
  readonly reason: string;
  readonly ruleId?: string;
  readonly playerReason?: string;
  readonly binding?: {
    readonly policyId: string;
    readonly policyVersion: string;
    readonly rule: string;
  };
}): WorldCommandAppend {
  // The mobility kernel includes the deciding binding in its diagnostic. Only the
  // journal receives that suffix, including when a helper passes the refusal on.
  const player =
    playerReason ??
    (reason.startsWith("Visitors cannot ") ? reason.replace(/ here under .*/su, " here.") : reason);
  const answer = refusedAt("payload", code, player);
  if (player === reason && !ruleId) return answer;
  return {
    ...answer,
    projectionDelta: {
      ...(ruleId && { ruleId }),
      ...(binding && { binding }),
      ...(player !== reason && { diagnostic: reason }),
    },
  };
}

/** Codes of a refusal that is the character's own no, said to whoever asked. */
const OWN_NO: ReadonlySet<string> = new Set(["declined", "will-not-climb", "not-known"]);

/**
 * An act that `characterId`, named as its visitor named them, was free to answer and declined. The act
 * changed nothing, so no event has their words: its receipt keeps who said them and after which event,
 * which a player's notebook reads. It is never part of the visitor's answer.
 */
export function answeredNo(
  { locked: { document, coveredHeadSequence }, spaceId }: Pick<VisitorAct, "locked" | "spaceId">,
  characterId: string,
  refusal: { readonly code: string; readonly reason: string },
  own = OWN_NO.has(refusal.code),
): WorldCommandAppend {
  const append = refused(refusal);
  if (!own) return append;
  return {
    ...append,
    projectionDelta: {
      answered: {
        characterId,
        reason: refusal.reason,
        spaceId,
        after: coveredHeadSequence.toString(),
        simulationTime: document.state.simulationTime.toString(),
      },
    },
  };
}

/** Asking or sending a respondent away cannot interrupt an active summons. */
export function stayingToHelp(
  act: VisitorAct,
  id: ObjectId,
  name: string,
): WorldCommandAppend | undefined {
  const evidence = act.locked.encounters;
  const deeds = act.perception?.policy.deeds;
  if (!evidence?.beliefs.length || !deeds?.encounters?.includes("fetch")) return;
  if (
    attendingCalls(act.state, [id], {
      ...evidence,
      deeds,
      policy: act.perception?.relationships ?? DEFAULT_RELATIONSHIP_POLICY,
    }).has(id)
  )
    return answeredNo(act, name, { code: "declined", reason: "I need to stay here and help." });
  return undefined;
}

/** A refusal that names the part of the command it is about. */
export function refusedAt(path: string, code: string, reason?: string): WorldCommandAppend {
  const denial = code === "light-unchanged" ? "state-condition" : code;
  return {
    outcome: "rejected",
    // Keep the specific explanation in the receipt and the journal's policy denial in the decision.
    ...(!ANSWERS.has(code) && {
      visitorDenial: denial === "no-harm" || denial === "cannot-help" ? "policy-denied" : denial,
    }),
    events: [],
    projectionDelta: null,
    stableResult: {
      status: "refused",
      refusal: { code, path, ...(reason === undefined ? {} : { reason }) },
    },
  };
}

/** The committed act with what the world's residents perceived of it, at `state`'s time. */
export function withPerceptions(
  { perception, commandId }: Pick<VisitorAct, "perception" | "commandId">,
  append: WorldCommandAppend,
  state: WorldState,
  perceive: (
    policy: WorldPerceptionPolicy,
    options: { readonly seekingFood: boolean },
  ) => readonly PerceivedCognition[],
): WorldCommandAppend {
  if (!perception) return append;
  try {
    return {
      ...append,
      perceptions: {
        ...perception,
        perceptions: perceive(perception.policy, {
          seekingFood: perception.relationships?.relationships === true,
        }),
        end: { commandId, simulationTime: cognitionTime(state.simulationTime) },
      },
    };
  } catch {
    // Leave drafts absent for recovery, as for kernel commands.
    return { ...append, perceptions: perception };
  }
}

/** The senses an act is settled with: its visitor, and everyone who might hear a change. */
export function settling(act: VisitorAct) {
  const { policy, current, senses, principalId, personaId, worldMembershipId, spaceId, commandId } =
    act;
  return {
    policy,
    current,
    senses,
    principalId,
    personaId,
    worldMembershipId,
    spaceId,
    commandId,
    ...(act.perception && { perceivers: act.perception.policy }),
    ...(act.locked.live && { live: act.locked.live }),
    listeners: act.locked.visitorListeners ?? [],
  };
}

/** What the visitor's hands hold, for an act on things: one that names no revision is refused. */
export function heldBy(act: VisitorAct) {
  const { holdings, visitorAnchor } = act.locked;
  if (!holdings || !visitorAnchor) throw new TypeError("visitor inventory unavailable");
  if (act.request.command.expected.partitionRevision === undefined)
    return {
      ok: false,
      refusal: refusedAt("command.expected.partitionRevision", "invalid-input"),
    } as const;
  return { ok: true, holdings, anchor: visitorAnchor } as const;
}

/** The hands of the visitor whose act it is, and the space they stand in. */
export type Held = Extract<ReturnType<typeof heldBy>, { ok: true }>;
