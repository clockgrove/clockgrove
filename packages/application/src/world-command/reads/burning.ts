// visit-after: lifting

import type { VisitRead } from "../visit-rule.js";

const burning: VisitRead = ({ locked, policy }, place) => {
  place.flames = true;
  for (const room of policy.spaces)
    for (const when of room.darkWhen ?? []) if ("thing" in when) place.referenced.add(when.thing);
  // An absent caller has empty senses until restored inside the selected place.
  const burning = locked.live?.visitors.burning() ?? locked.visitorSenses?.burning ?? [];
  for (const id of burning) place.referenced.add(id);
};
export default burning;
