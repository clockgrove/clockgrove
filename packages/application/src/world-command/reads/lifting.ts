import { liftingPersonas } from "@clockgrove/kernel";
import type { VisitRead } from "../visit-rule.js";

const lifting: VisitRead = ({ world }, { receivers, personas, referenced }) => {
  // Whoever lifts with others bears a share of it beside what they hold.
  for (const persona of liftingPersonas(world)) {
    receivers.add(persona);
    personas.push(persona);
  }
  // Where each thing being lifted is says whether who goes away lets go of it.
  for (const { objectId } of world.lifts ?? []) referenced.add(objectId);
};
export default lifting;
