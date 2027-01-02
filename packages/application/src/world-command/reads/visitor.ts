// visit-before: lifting
import type { VisitRead } from "../visit-rule.js";

const visitor: VisitRead = ({ anchor, policy, personaId }, place) => {
  place.spaces.unshift(anchor ?? policy.entrySpaceId);
  place.personas.unshift(personaId);
  place.receivers.add(personaId);
};
export default visitor;
