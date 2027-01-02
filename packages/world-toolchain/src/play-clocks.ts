import type { GameCondition, WorldBehaviorPolicy } from "../../domain/src/index.js";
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
          "setting",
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
  ]);
  for (const process of behavior.processes ?? []) reasons.add(`process ${process.id}`);
  unknownParts(reasons, policy, [
    "type",
    "schemaVersion",
    "entrySpaceId",
    "spaces",
    "entities",
    "mobility",
    "bodies",
    "carrying",
    "fastenings",
    "game",
    "actLengths",
    "maximumPlayers",
    // Access and presentation settings do not advance or observe play time.
    "livingOnly",
    "sharedGuests",
    "privateGuests",
    "allowedMedia",
    "guestMedia",
    "presentation",
    "opening",
    "narrator",
    "eventPhrasing",
    "gazette",
    "games",
  ]);
  if (policy.bodies?.some((b) => b.tiredness)) reasons.add("body tiredness");
  for (const setting of policy.commons?.settings ?? [])
    if (setting.kind === "hours") reasons.add(`opening hours ${setting.id}`);
  for (const game of policy.games ?? []) {
    unknownParts(reasons, game, [
      "id",
      "name",
      "about",
      "space",
      "players",
      "start",
      "starts",
      "atOnce",
      "endings",
      "score",
      "givingUp",
      "agreeing",
      "tests",
      "turns",
    ]);
    if (game.abandonAfterMs !== undefined) reasons.add(`abandonment of ${game.id}`);
    for (const ending of game.endings)
      checkCondition(ending.when, `ending ${game.id}/${ending.id}`, reasons);
    for (const point of game.score?.points ?? [])
      checkCondition(point.when, `score for ${game.id}/${point.id}`, reasons);
  }
  return reasons;
}
