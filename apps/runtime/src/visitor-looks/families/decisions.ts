import { residentActs, sensesOf, visitorsOf } from "@clockgrove/kernel";
import { installedPerceptionPolicy } from "../../scene-perceptions.js";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    decisions: true;
  }
  interface LookFields {
    readonly encounters: ReturnType<typeof residentActs>;
  }
}
export const decisionsLookFamily: LookFamily<"decisions"> = {
  id: "decisions",
  acts({ installed: { policy }, visitor, authorization, state }) {
    if (!policy.residentDecisions) return [];
    const self = { ...visitor, principalId: authorization.principalId };
    const bodies = visitorsOf(state);
    const spaceId = bodies.body(self)?.spaceId;
    return spaceId
      ? residentActs(policy, state, { ...self, spaceId, senses: sensesOf(bodies, self) })
      : [];
  },
  looks: [
    {
      order: 71,
      show({
        watching,
        state,
        resources,
        authorization,
        visitor,
        sight: { policy, observer },
        view,
      }) {
        if (watching || !policy.residentDecisions) return {};
        const encounters = residentActs(
          policy,
          state,
          {
            ...visitor,
            principalId: authorization.principalId,
            senses: observer.senses,
            spaceId: view.spaceId,
          },
          installedPerceptionPolicy(resources),
        );
        return encounters.length ? { encounters } : {};
      },
    },
  ],
};
