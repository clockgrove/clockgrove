import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import type { VisitorIdentity, WorldState } from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../../cognition/perceptions.js";
import { characterHere } from "../characters.js";
import type { VisitorFamily } from "../family.js";
import type { VisitorSenses } from "../knowledge.js";
import type { VisitorMap } from "../map.js";
import { visitorAudience } from "../witnesses.js";

declare module "../family.js" {
  interface VisitorFamilies {
    decisions: true;
  }
}

// An encounter is one gesture, with the same default length as an emote.
export const decisionsFamily: VisitorFamily<"decisions"> = {
  id: "decisions",
  lengths: { encounter: 0 },
};

// The same test governs the menu, an interpretation of the player's words and the locked act.
// package-export
export function residentActs(
  policy: VisitorMap,
  state: WorldState,
  who: VisitorIdentity & { spaceId: SpaceId; senses: VisitorSenses },
  perception?: WorldPerceptionPolicy,
) {
  if (!policy.residentDecisions) return [];
  const { seen } = visitorAudience(state, who.spaceId, { ...who, policy }, perception);
  return policy.residentDecisions.flatMap(({ actorId, spaceId, when }) => {
    if (spaceId !== who.spaceId || when.kind !== "act") return [];
    const id = decodeOpaqueId(actorId, "ObjectId");
    const met = characterHere(policy, state, who, id);
    return seen.includes(id) && met.ok && !met.character.containment?.containerId
      ? [{ kind: "encounter" as const, label: when.label }]
      : [];
  });
}
