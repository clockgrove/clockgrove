// visit-after: sounds
import { textsIn } from "../../visitor/reading.js";
import type { WorldPerceptionPolicy } from "../../world-perception.js";
import type { VisitRead } from "../visit-rule.js";

/** Everything a world's perception policy names: whoever perceives, and what its rules are about. */
export function perceptionNames({ actors, policy }: WorldPerceptionPolicy): Iterable<string> {
  return textsIn([actors, policy]);
}

const perception: VisitRead = ({ perceiver, personaId }, { referenced }) => {
  if (!perceiver) return;
  referenced.add(`scene:${personaId}`);
  for (const name of textsIn(perceiver.policy)) referenced.add(name);
};
export default perception;
