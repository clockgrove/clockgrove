import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import type { VisitorIdentity } from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../../cognition/perceptions.js";
import { characterHere } from "../characters.js";
import type { VisitorFamily } from "../family.js";
import type { VisitorSenses } from "../knowledge.js";
import type { VisitorMap } from "../map.js";
import type { MobilityState } from "../possessions.js";
import { visitorInView } from "../reach.js";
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
export function residentActs(
  policy: VisitorMap,
  current: MobilityState,
  who: VisitorIdentity & { spaceId: SpaceId; senses: VisitorSenses },
  perception?: WorldPerceptionPolicy,
) {
  if (!policy.residentDecisions) return [];
  const { state } = current;
  const visible = visitorInView(policy, current, who, who.spaceId);
  const { seen } = visitorAudience(state, who.spaceId, { ...who, policy }, perception);
  return policy.residentDecisions.flatMap(({ actorId, spaceId, when }) => {
    if (spaceId !== who.spaceId || when.kind !== "act") return [];
    const id = decodeOpaqueId(actorId, "ObjectId");
    const local = visible?.get(id);
    if (!local?.loose || local.held) return [];
    const met = characterHere(policy, state, who, id);
    return seen.includes(id) && met.ok ? [{ kind: "encounter" as const, label: when.label }] : [];
  });
}
