import type { GameCondition, WorldBehaviorPolicy, WorldState } from "../../domain/src/index.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";

// Only these declarations and state parts have been audited for comparison without
// simulationTime. New sections must keep histories distinct until audited too.
function unknownParts(reasons: Set<string>, value: object, safe: readonly string[]) {
  for (const key of Object.keys(value)) if (!safe.includes(key)) reasons.add(key);
}

function checkCondition(condition: GameCondition, where: string, reasons: Set<string>) {
  switch (condition.is) {
    case "not":
      checkCondition(condition.of, where, reasons);
      break;
    case "all":
    case "any":
      for (const part of condition.of) checkCondition(part, where, reasons);
      break;
    default:
      if (
        ![
          "thing-in",
          "thing-inside",
          "thing-state",
          "amount",
          "player-in",
          "player-holds",
          "score",
          "tried",
        ].includes(condition.is)
      )
        reasons.add(`${condition.is === "elapsed" ? "elapsed time" : condition.is} in ${where}`);
  }
}

export function playClocks(policy: VisitorPolicy, behavior: WorldBehaviorPolicy) {
  const reasons = new Set<string>();
  unknownParts(reasons, behavior, [
    "schemaVersion",
    "version",
    "decisionIntervalMs",
    "hungerPerInterval",
    "wetnessPerInterval",
    "dryingPerInterval",
    "hungerWeight",
    "shelterWeight",
  ]);
  for (const process of behavior.processes ?? []) reasons.add(`process ${process.id}`);
  unknownParts(reasons, policy, [
    "type",
    "schemaVersion",
    "entrySpaceId",
    "spaces",
    "entities",
    "mobility",
    "game",
    "actLengths",
    "maximumPlayers",
    // Access and presentation settings do not advance or observe play time.
    "sharedGuests",
    "allowedMedia",
    "guestMedia",
    "presentation",
    "opening",
    "narrator",
    "eventPhrasing",
    "gazette",
    "games",
  ]);
  for (const setting of policy.commons?.settings ?? []) reasons.add(`opening hours ${setting.id}`);
  for (const game of policy.games ?? []) {
    unknownParts(reasons, game, [
      "id",
      "name",
      "about",
      "space",
      "players",
      "start",
      "atOnce",
      "turns",
      "endings",
      "score",
      "givingUp",
      "agreeing",
    ]);
    if (game.abandonAfterMs !== undefined) reasons.add(`abandonment of ${game.id}`);
    for (const ending of game.endings)
      checkCondition(ending.when, `ending ${game.id}/${ending.id}`, reasons);
    for (const point of game.score?.points ?? [])
      checkCondition(point.when, `score for ${game.id}/${point.id}`, reasons);
  }
  return reasons;
}

// Needs and pending decisions are keyed by relative time. Game start times
// remain in the key and can affect play only through a timed game declaration.
export function canMerge(state: Partial<WorldState>, reasons: Set<string>) {
  unknownParts(reasons, state, [
    "schemaVersion",
    "tenantId",
    "worldId",
    "timelineId",
    "partitionId",
    "revision",
    "simulationTime",
    "weather",
    "spatialFrames",
    "spatialRegions",
    "entities",
    "visitors",
    "games",
  ]);
  for (const region of state.spatialRegions ?? [])
    if (region.dwell) reasons.add(`dwell in ${region.regionId}`);
  for (const entity of state.entities ?? [])
    unknownParts(reasons, entity, [
      "authoredComponentIds",
      "objectId",
      "spaceId",
      "archetypeId",
      "pose",
      "blockingRadius",
      "containment",
      "resource",
      "lifecycle",
      "needs",
      "personality",
      "physics",
      "shelter",
      "weatherProtection",
      "locationId",
      "selectedAction",
      "conversationMode",
      "scriptedConversationLines",
      "heldBy",
    ]);
  for (const visitor of state.visitors ?? [])
    unknownParts(reasons, visitor, [
      "principalId",
      "personaId",
      "worldMembershipId",
      "spaceId",
      "placedBy",
      "turn",
      "discoveries",
      "crossings",
      "knowHow",
    ]);
  return reasons.size === 0;
}
