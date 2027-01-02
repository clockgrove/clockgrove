import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import { validateGifts } from "../gifts.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";
import { type VisitorIdentity } from "../visitor-body.js";

declare module "../section.js" {
  interface WorldSections {
    gifts: { state: "gifts"; command: "gifts" };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly gifts?: readonly {
      readonly id: string;
      readonly from: VisitorIdentity;
      readonly to: VisitorIdentity;
      readonly objectId: ObjectId;
      readonly spaceId: SpaceId;
    }[];
  }
}
export const giftsSection: WorldSection<"gifts"> = {
  id: "gifts",
  state: {
    gifts: { ends: true, check: (state) => validateOwnedPart(state.gifts!, validateGifts) },
  },
};
