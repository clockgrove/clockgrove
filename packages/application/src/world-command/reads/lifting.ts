import { liftingPersonas } from "@clockgrove/kernel";
import type { VisitRead } from "../visit-rule.js";

const lifting: VisitRead = ({ world, anchor }, { receivers, personas, referenced }) => {
  for (const { asker, helper, objectId } of world.holdsFor ?? []) {
    referenced.add(objectId);
    personas.push(asker.personaId);
    receivers.add(asker.personaId);
    if (helper.kind === "persona") {
      personas.push(helper.personaId);
      receivers.add(helper.personaId);
    } else referenced.add(helper.objectId);
  }
  // Whoever lifts with others bears a share of it beside what they hold.
  for (const persona of liftingPersonas(world)) {
    receivers.add(persona);
    personas.push(persona);
  }
  for (const { helper, spaceId } of world.waySupport ?? []) {
    if (spaceId !== anchor) continue;
    if (helper.kind === "persona") personas.push(helper.personaId);
    else referenced.add(helper.objectId);
  }
  // Where each thing being lifted is says whether who goes away lets go of it.
  for (const { objectId } of world.lifts ?? []) referenced.add(objectId);
};
export default lifting;
