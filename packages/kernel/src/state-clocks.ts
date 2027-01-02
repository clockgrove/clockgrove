// package-export: *
import type { WorldState } from "@clockgrove/domain";

const EXPOSURE: ReadonlySet<string> = new Set([
  "things",
  "spilled",
  "pours",
  "ties",
  "masses",
  "integratedAt",
  "intervalMs",
  "fire",
  "fuels",
  "fixedSkies",
  "covered",
  "water",
] satisfies (keyof NonNullable<WorldState["elements"]>)[]);

// Only audited fields may be compared without absolute time. The caller
// must still compare needs, exposure and pending work relative to the play clock.
export function canMergePlayState(state: Partial<WorldState>, reasons: Set<string>) {
  function check(value: object, safe: readonly string[]) {
    for (const key of Object.keys(value)) if (!safe.includes(key)) reasons.add(key);
  }
  check(state, [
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
    "gifts",
    "games",
    "elements",
  ]);
  // Exposure follows only the readings, places and weather compared here, one interval at a time.
  // Rising and falling water has not been audited, nor has any part added later.
  const { elements } = state;
  if (elements) {
    const parts = new Set<string>();
    for (const key of Object.keys(elements)) if (!EXPOSURE.has(key)) parts.add(key);
    if (parts.size) reasons.add(`elements (${[...parts].join(", ")})`);
  }
  for (const region of state.spatialRegions ?? [])
    if (region.dwell) reasons.add(`dwell in ${region.regionId}`);
  for (const entity of state.entities ?? [])
    check(entity, [
      "authoredComponentIds",
      "objectId",
      "spaceId",
      "archetypeId",
      "pose",
      "blockingRadius",
      "containment",
      "resource",
      "lifecycle",
      "actor",
      "leftOnDeparture",
      "personality",
      "physics",
      "shelter",
      "weatherProtection",
      "locationId",
      "selectedAction",
      "errand",
      "workSites",
      "conversationMode",
      "scriptedConversationLines",
      "heldBy",
      "carriage",
      "ownership",
    ]);
  for (const visitor of state.visitors ?? [])
    check(visitor, [
      "principalId",
      "personaId",
      "worldMembershipId",
      "spaceId",
      "placedBy",
      "turn",
      "moves",
      // Last-seen names, light and exits have no deadline or clock reading.
      "places",
      "discoveries",
      "touchFinds",
      "felt",
      "crossings",
      "knowHow",
    ]);
  return reasons.size === 0;
}
