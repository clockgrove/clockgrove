import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import { z } from "zod";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";
import { type VisitorIdentity, visitorKey } from "../visitor-body.js";
import type { WorldState } from "../world.js";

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
const id = z.string().min(1);
const player = z.strictObject({ principalId:id, personaId:id, worldMembershipId:id });
const schema = z.array(z.strictObject({ id, from:player, to:player, objectId:id, spaceId:id })).min(1);
function validate(value:NonNullable<WorldState["gifts"]>) {
  schema.parse(value);
  const pairs = new Set(value.map(g=>JSON.stringify([visitorKey(g.from),visitorKey(g.to)])));
  if(pairs.size!==value.length || new Set(value.map(g=>g.id)).size!==value.length || value.some(g=>g.from.personaId===g.to.personaId)) throw new TypeError("Invalid gift offers");
}
export const giftsSection:WorldSection<"gifts"> = {
 id:"gifts",
 state:{gifts:{ends:true,check:state=>validateOwnedPart(state.gifts!,validate)}}
};
