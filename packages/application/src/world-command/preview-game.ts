import {
  ContractDecodeError,
  decodeAttributionEnvelope,
  decodeOpaqueId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import { type AccountEvidence, type VisitorBody, visitorKey } from "@clockgrove/domain";
import { isPlaced, sensesOf, visitorActLength, visitorsOf } from "@clockgrove/kernel";
import { type Named, type VisitorOffer, visitorScene } from "../visitor/offers.js";
import { admitVisitorAct } from "../visitor-command.js";
import { admittedOrder } from "./acting.js";
import { withGames } from "./games.js";
import { VisitorBusyError, visitorActKind } from "./play-time.js";
import { withRounds } from "./rounds.js";
import type { LockedPartitionState } from "./types.js";
import { runVisit, type Visit, type visitorMoveJudge } from "./visit.js";

/** Project a visitor's own menu and decisions. No live partition, append port or model enters a branch. */
export function previewGame(
  [request, locked, installed, behavior]: Parameters<typeof visitorMoveJudge>,
  document: LockedPartitionState["document"],
  body: VisitorBody,
  name: (id: string) => Named,
  accountEvidence?: AccountEvidence,
) {
  const { state } = document;
  const { personaId, principalId, worldMembershipId } = body;
  const identity = { personaId, principalId, worldMembershipId };
  const visitors = visitorsOf(state);
  const players = visitors.all().filter((v) => !v.needs?.diedBy);
  const bodies = players.filter(isPlaced);
  const nearby = bodies.filter(
    (v) => v.spaceId === body.spaceId && v.personaId !== personaId && !v.coverId,
  );
  const senses = sensesOf(visitors, identity);
  const snapshot: LockedPartitionState = {
    document,
    revision: state.revision,
    coveredHeadSequence: locked.coveredHeadSequence,
    packContentHash: installed.contentHash,
    schedules: locked.schedules,
    ...(locked.gameTables && { gameTables: locked.gameTables }),
    ...(locked.clockPolicy && { clockPolicy: locked.clockPolicy }),
    ...(locked.visitorRoles && { visitorRoles: locked.visitorRoles }),
    visitorAnchor: body.spaceId,
    visitorSenses: senses,
    players,
    visitorListeners: bodies,
    holdings: {
      presentPersonas: nearby.map((v) => v.personaId),
      possessions: visitors.held(),
    },
  };
  const { inputs } = request.authorityDecision;
  // Helpers act as themselves, with only their own roles. The caller's authority stays intact.
  const standing =
    inputs.personaId === personaId &&
    inputs.worldMembershipId === worldMembershipId &&
    inputs.principalId === principalId
      ? undefined
      : { visitor: identity, offset: 0, roles: locked.visitorRoles?.[visitorKey(body)] ?? [] };
  const commandId = decodeOpaqueId("hint-" + state.revision, "CommandId");
  const attribution = {
    ...request.command.attribution,
    ...identity,
    effectiveActorId: personaId,
    causalRootActionId: decodeOpaqueId(commandId, "ActionId"),
  };
  const judge = (
    type: string,
    payload: VisitorOffer["payload"],
    inspect?: Visit["inspect"],
    warningActHash?: string,
  ) => {
    const asked = {
      ...request,
      command: {
        ...request.command,
        commandId,
        attribution,
        type,
        payload,
        expected: { partitionRevision: state.revision },
      },
    };
    try {
      const admitted = standing
        ? admittedOrder({ type, payload }, installed, personaId)
        : admitVisitorAct(asked, installed);
      if (!admitted) return;
      const result = runVisit(
        {
          admitted,
          installed,
          referee: undefined,
          ...(accountEvidence && { accountEvidence }),
          ...(inspect && { inspect }),
        },
        asked,
        warningActHash ? { ...snapshot, warningActHash } : snapshot,
        decodeAttributionEnvelope({
          ...attribution,
          authorityDecisionId: asked.authorityDecision.authorityDecisionId,
        }),
        behavior,
        state,
        senses,
        undefined,
        visitors.shared() || locked.sharedWorld === true,
        standing,
      );
      return { asked, result };
    } catch (error) {
      if (error instanceof VisitorBusyError || error instanceof ContractDecodeError) return;
      throw error;
    }
  };
  let offers: readonly VisitorOffer[] | undefined;
  judge("visitor.examine", { schemaVersion: 1, target: "here" }, (act) => {
    const scene = visitorScene(act, "", {
      people: nearby.map((v) => name(v.personaId)),
      residents: [],
      passed: [],
    });
    if (scene) offers = act.offers(scene);
  });
  return {
    offers,
    advance({ type, payload }: VisitorOffer) {
      let preview = judge(type, payload);
      // A route can include the player's confirmation. Never issue it outside the projection.
      const refusal = (
        preview?.result.stableResult as { refusal?: { code: string; actHash?: string } } | undefined
      )?.refusal;
      if (refusal?.code === "confirmation-required" && refusal.actHash)
        preview = judge(
          type,
          { ...payload, confirmCommandId: commandId },
          undefined,
          refusal.actHash,
        );
      if (!preview) return;
      const { asked, result } = preview;
      if (result.outcome !== "committed" || !result.after) return;
      const duration =
        type === "visitor.wait"
          ? Number(payload.minutes) * 60000
          : result.takesNoTime
            ? 0
            : visitorActLength(installed.policy, visitorActKind(type, payload));
      const simulationTime = (state.simulationTime + BigInt(duration)) as SimTimeMs;
      const after = { ...result.after, state: { ...result.after.state, simulationTime } };
      const step = {
        ...result,
        after,
        ...(result.state && { state: { ...result.state, simulationTime } }),
      };
      // Settle only a round closed by submissions, never guess a deadline.
      const closed = withRounds(
        {
          request: asked,
          locked: snapshot,
          behavior,
          installed,
          perception: undefined,
          wallTime: () => 0n,
        },
        step,
      );
      const settled = withGames(
        asked,
        snapshot,
        closed,
        installed.policy,
        false,
        undefined,
        state.simulationTime,
      );
      return settled.after;
    },
  };
}
