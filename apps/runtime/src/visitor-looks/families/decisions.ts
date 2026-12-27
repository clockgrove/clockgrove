import { residentActs, sensesOf, visitorsOf } from "@clockgrove/kernel";
import { installedPerceptionPolicy } from "../../scene-perceptions.js";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    decisions: true;
  }
}
export const decisionsLookFamily: LookFamily<"decisions"> = {
  id: "decisions",
  acts({ installed: { policy, facts }, resources, visitor, authorization, state }) {
    if (!policy.residentDecisions) return [];
    const self = { ...visitor, principalId: authorization.principalId };
    const bodies = visitorsOf(state);
    const spaceId = bodies.body(self)?.spaceId;
    return spaceId
      ? residentActs(
          { ...policy, ...(facts && { facts }) },
          { state, possessions: bodies.held() },
          { ...self, spaceId, senses: sensesOf(bodies, self) },
          installedPerceptionPolicy(resources),
        )
      : [];
  },
};
